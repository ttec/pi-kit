import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  VOICE_AUDIO_API_PATH,
  VOICE_AUDIO_REST_MAX_BYTES,
  VoiceAudioPairRequestSchema,
  VoiceCatalogPageSchema,
  VoiceSidecarPairedConnectionSchema,
} from '@pi-kit/protocol';
import type { BackendEndpoint } from '@pi-kit/service-host';

interface PipecatRuntime {
  executable: string;
  pluginDir: string;
}

export type PipecatStatus = 'starting' | 'connecting' | 'connected' | 'already-connected' | 'unavailable' | 'timed-out';

const pythonIn = (directory: string) =>
  process.platform === 'win32' ? join(directory, 'Scripts', 'python.exe') : join(directory, 'bin', 'python');

export function resolvePipecatRuntime(options: {
  configuredPython?: string;
  userData: string;
  resources?: string;
  pluginDir: string;
}): PipecatRuntime | undefined {
  const candidates =
    options.configuredPython !== undefined
      ? [options.configuredPython]
      : [
          ...(options.resources ? [pythonIn(join(options.resources, 'pipecat-runtime'))] : []),
          pythonIn(join(options.userData, 'pipecat-runtime')),
        ];
  try {
    if (!isAbsolute(options.pluginDir)) return undefined;
    const pluginDir = realpathSync(options.pluginDir);
    if (!statSync(join(pluginDir, 'voice_transport', '__main__.py')).isFile()) return undefined;
    for (const executable of candidates) {
      if (!isAbsolute(executable)) continue;
      try {
        accessSync(executable, constants.X_OK);
        // Keep the venv path on platforms where python is a symlink to the base interpreter.
        if (statSync(executable).isFile()) return { executable, pluginDir };
      } catch {
        continue;
      }
    }
  } catch {
    // The desktop remains usable when its optional voice runtime is unavailable.
  }
  return undefined;
}

type Child = ChildProcessByStdio<Writable, Readable, Readable | null>;
const bootstrap =
  'import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); runpy.run_module("voice_transport",run_name="__main__")';

function launchPython({ executable, pluginDir }: PipecatRuntime): Child {
  // Give Python its system directories without inheriting provider keys, Python overrides, or a shell search path.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_ALL)$/i.test(key),
    ),
  );
  if (process.argv.includes('--realtime-local-vad')) env['PI_KIT_REALTIME_LOCAL_VAD'] = '1';
  return spawn(executable, ['-I', '-B', '-c', bootstrap, pluginDir, '--profiles', '--managed'], {
    cwd: pluginDir,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

const workDiagnostic =
  /^PI_KIT_WORK_ACTION (modular|gpt-live) (?:(?:bindingNoEvent|bindingCrossedTurn|bindingNoUserTurn|bindingMissingTimes|bindingTimingMismatch|bindingSnapshotMismatch|bindingAccepted|bindingFinalIneligible) -|(?:catalog|generationBound|generationUnbound|callBindingMissing|callSuperseded|profileInactive|finalIneligible|selected|unbound|invalidArguments|transportUnavailable|verificationUnavailable|receiptUnknown|receipt_(?:done|queued|delivered|placementPending|instructionRequired|unavailable|ambiguous|unknown|confirmationRequired|cancelled|stale|useApp|conflict)) (?:resolveWorkRequest|createWorkThread|sendWorkMessage|renameWorkThread|focusWorkThread|forkWorkThread|cloneWorkThread|restoreWorkThread|archiveWorkThread|deleteWorkThread|syncWorktree|mergeWorktree|moveWorkThreadIntoWorktree|createWorktreeBranch|handOffWorkThreadToLocal|confirmWorkAction|cancelWorkAction|answerWorkQuestion))$/u;

const realtimeStartupDiagnostic =
  /^PI_KIT_REALTIME_START (?:connect|configuration|history|receive|closed|provider_auth|provider_model|provider_invalid_request|provider_error)(?: (?:session|history|connection)\/(?:missing|unknown|invalid|unsupported|other)\/(?:audio|transcription|vad|voice|tools|tokens|history|session|other))?$/u;

const realtimeInterruptionDiagnostic =
  /^PI_KIT_REALTIME_INTERRUPT (?:speech \d{13} \d{1,12} \d{1,12}|(?:provider|local) \d{13})$/u;

function readWorkDiagnostics(stderr: Readable, publish: (line: string) => void): void {
  let pending = '';
  let oversized = false;
  stderr.on('data', (chunk: Buffer) => {
    for (const [index, part] of chunk.toString('utf8').split('\n').entries()) {
      if (index > 0) {
        const line = pending.replace(/\r$/u, '');
        if (
          !oversized &&
          (workDiagnostic.test(line) ||
            realtimeStartupDiagnostic.test(line) ||
            realtimeInterruptionDiagnostic.test(line))
        )
          publish(line);
        pending = '';
        oversized = false;
      }
      if (!oversized) {
        if (pending.length + part.length <= 128) pending += part;
        else oversized = true;
      }
    }
  });
}

async function pairingFrom(child: Child, signal: AbortSignal) {
  const discard = () => child.stdout.destroy();
  signal.addEventListener('abort', discard, { once: true });
  try {
    signal.throwIfAborted();
    let received = Buffer.alloc(0);
    for await (const data of child.stdout) {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (received.length + chunk.length > VOICE_AUDIO_REST_MAX_BYTES) break;
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(10);
      if (newline !== -1) {
        if (newline !== received.length - 1) break;
        return VoiceAudioPairRequestSchema.parse(JSON.parse(received.toString('utf8')));
      }
    }
    throw new Error('Pipecat pairing handoff is unavailable.');
  } finally {
    signal.removeEventListener('abort', discard);
    discard();
  }
}

/** The desktop owns this process for its lifetime. The service host and existing pair owners retain their own lifecycle. */
export class ManagedPipecat {
  private readonly shutdown = new AbortController();
  private stopChild?: () => Promise<void>;
  private stopping?: Promise<void>;

  constructor(
    private readonly launch: (runtime: PipecatRuntime) => Child = launchPython,
    private readonly request: typeof fetch = fetch,
    private readonly startupTimeoutMs = 15_000,
  ) {}

  async start(
    runtime: PipecatRuntime | undefined,
    { url, port, token }: BackendEndpoint,
    origin: string,
    status: (value: PipecatStatus) => void,
    diagnostic?: (line: string) => void,
  ): Promise<void> {
    const timeout = AbortSignal.timeout(this.startupTimeoutMs);
    const exited = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, timeout, exited.signal]);
    const post = (path: string, body: object) =>
      this.request(url + path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      });
    const hasOwner = async () => {
      const response = await post('/api/voice-catalog/list', {});
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Pipecat availability is unknown.');
      }
      return VoiceCatalogPageSchema.parse(await response.json()).paired;
    };
    try {
      signal.throwIfAborted();
      if (url !== `http://127.0.0.1:${port}`) throw new Error('A local backend is required.');
      const paired = await hasOwner();
      signal.throwIfAborted();
      if (paired || !runtime) {
        status(paired ? 'already-connected' : 'unavailable');
        return;
      }

      status('starting');
      const child = this.launch(runtime);
      if (child.stderr && diagnostic) readWorkDiagnostics(child.stderr, diagnostic);
      else child.stderr?.resume();
      child.once('error', () => exited.abort());
      child.once('exit', () => exited.abort());
      child.stdin.on('error', () => undefined);
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      this.stopChild = async () => {
        child.stdin.end();
        if (await Promise.race([closed.then(() => true), delay(500, false, { ref: false })])) return;
        child.kill('SIGKILL');
        await Promise.race([closed, delay(500, undefined, { ref: false })]);
      };
      const pairing = await pairingFrom(child, signal);
      signal.throwIfAborted();
      status('connecting');
      const response = await post(`${VOICE_AUDIO_API_PATH}/pair`, pairing);
      if (!response.ok) {
        await response.body?.cancel();
        // A manually paired owner may have appeared after the initial catalog read.
        if (response.status === 503 && (await hasOwner())) {
          signal.throwIfAborted();
          await this.closeChild();
          if (!this.shutdown.signal.aborted) status('already-connected');
          return;
        }
        throw new Error('Pipecat pairing was rejected.');
      }
      const connected = VoiceSidecarPairedConnectionSchema.parse(await response.json());
      signal.throwIfAborted();
      if (connected.processStartId !== pairing.processStartId || connected.endpoint !== pairing.endpoint)
        throw new Error('Pipecat pairing acknowledged a different process.');
      status('connected');
    } catch {
      const failure = timeout.aborted ? 'timed-out' : 'unavailable';
      await this.closeChild();
      if (!this.shutdown.signal.aborted) status(failure);
    }
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    await this.closeChild();
  }

  private async closeChild(): Promise<void> {
    const stopChild = this.stopChild;
    this.stopChild = undefined;
    if (stopChild) this.stopping = stopChild();
    await this.stopping;
  }
}
