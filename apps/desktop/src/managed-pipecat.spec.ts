import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ManagedPipecat } from './managed-pipecat';

const endpoint = { url: 'http://127.0.0.1:4567', port: 4567, token: 'stub-owner' };
const pairing = {
  endpoint: 'ws://127.0.0.1:12345/control',
  processStartId: 'd9c53db2-1677-4684-9242-c2764b227203',
  code: 'a'.repeat(64),
};
const connection = {
  endpoint: pairing.endpoint,
  processStartId: pairing.processStartId,
  backendConnectionId: pairing.processStartId,
};
const runtime = { executable: process.execPath, pluginDir: process.cwd() };

function fixture(script: string, options: { paired?: boolean; response?: typeof connection; timeout?: number } = {}) {
  const launch = vi.fn(() => spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] }));
  const request = vi.fn<typeof fetch>(async (url) =>
    Response.json(
      String(url).endsWith('/list')
        ? { chats: [], profiles: [], paired: options.paired ?? false }
        : (options.response ?? connection),
    ),
  );
  const owner = new ManagedPipecat(launch, request, options.timeout ?? 5000);
  const status = vi.fn();
  const diagnostic = vi.fn();
  return {
    owner,
    launch,
    request,
    status,
    diagnostic,
    start: () => owner.start(runtime, endpoint, 'app://pi-kit', status, diagnostic),
  };
}

const emitsPairing = `console.log(${JSON.stringify(JSON.stringify(pairing))});`;
const exitsOnEof = 'process.stdin.on("end", () => process.exit(0)); process.stdin.resume();';

describe('managed Pipecat', () => {
  it('forwards only fixed diagnostics from the child', async () => {
    const valid = 'PI_KIT_WORK_ACTION gpt-live selected resolveWorkRequest';
    const binding = 'PI_KIT_WORK_ACTION gpt-live bindingCrossedTurn -';
    const realtime = 'PI_KIT_REALTIME_START provider_invalid_request';
    const f = fixture(
      emitsPairing +
        `process.stderr.write(${JSON.stringify(`provider transcript\n${valid} private argument\n${realtime} private argument\n${'x'.repeat(256)}\n${valid}\n${binding}\n${realtime}\n`)});` +
        exitsOnEof,
    );
    try {
      await f.start();
      await vi.waitFor(() => expect(f.diagnostic.mock.calls).toEqual([[valid], [binding], [realtime]]));
    } finally {
      await f.owner.stop();
    }
  });
  it('pairs through the authenticated backend and stops only its own child on EOF', async () => {
    const f = fixture(emitsPairing + exitsOnEof);
    try {
      await f.start();
      const child = f.launch.mock.results[0].value;
      expect(child.exitCode).toBeNull();
      expect(f.request).toHaveBeenLastCalledWith(
        `${endpoint.url}/api/voice-audio/pair`,
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: `Bearer ${endpoint.token}`, Origin: 'app://pi-kit' }),
          body: JSON.stringify(pairing),
          redirect: 'error',
        }),
      );
      expect(f.status.mock.calls.flat()).toEqual(['starting', 'connecting', 'connected']);
      const closed = once(child, 'close');
      await f.owner.stop();
      expect(await closed).toEqual([0, null]);
    } finally {
      await f.owner.stop();
    }
  });

  it('uses an existing pairing without starting a process', async () => {
    const f = fixture('', { paired: true });
    await f.start();
    await f.owner.stop();
    expect(f.status.mock.calls.flat()).toEqual(['already-connected']);
    expect(f.launch).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it('reports launch failure without passing child output through', async () => {
    const f = fixture('console.log("private diagnostic"); process.exit(1);');
    await f.start();
    expect(f.status.mock.calls.flat()).toEqual(['starting', 'unavailable']);
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it('rejects a backend acknowledgement for a different process and closes the child', async () => {
    const f = fixture(emitsPairing + exitsOnEof, {
      response: { ...connection, processStartId: '3ac54c59-8414-4bf9-9918-7dd5ef59c628' },
    });
    await f.start();
    expect(f.status.mock.calls.flat()).toEqual(['starting', 'connecting', 'unavailable']);
    expect(f.launch.mock.results[0].value.exitCode).toBe(0);
  });

  it('times out and terminates a child that ignores stdin closure', async () => {
    const f = fixture('setInterval(() => {}, 1000);', { timeout: 250 });
    await f.start();
    expect(f.status.mock.calls.flat()).toEqual(['starting', 'timed-out']);
    const child = f.launch.mock.results[0].value;
    expect(child.signalCode ?? child.exitCode).not.toBeNull();
    expect(f.request).toHaveBeenCalledTimes(1);
  });
});
