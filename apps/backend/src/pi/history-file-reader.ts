import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deserialize } from 'node:v8';
import { Worker } from 'node:worker_threads';
import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import { CHAT_HISTORY_LIMITS } from '@pi-kit/protocol';
import { piResolution } from './load-pi';

export class PiHistoryFileError extends Error {
  constructor(readonly reason: 'changed' | 'corrupt' | 'limit' | 'storage') {
    super('The history session file could not be read.');
  }
}

interface FileReadOptions {
  signal: AbortSignal;
  leafHint?: string;
  leafMtime?: number;
  anchor?: string;
  maxTransferBytes?: number;
}

interface FileHistory {
  kind: 'read';
  entries: PiSessionEntry[];
  leafId: string | null;
  sessionId?: string;
  fileIdentity: string;
  fileVersion: string;
}

type FileReadResult = { kind: 'read'; data: ArrayBuffer } | { kind: 'missing' | 'corrupt' | 'limit' | 'storage' };

const maxQueued = 32;
const maxTransportBytes = 128 * 1024 * 1024;

const pending = new Set<() => void>();
let running = false;

function startNext(): void {
  if (running || pending.size === 0) return;
  const [start] = pending;
  pending.delete(start);
  running = true;
  start();
}

function workerPath(): string {
  const built = join(__dirname, 'assets', 'pi-history-file.worker.mjs');
  return existsSync(built) ? built : join(__dirname, '../assets', 'pi-history-file.worker.mjs');
}

function runWorker(path: string, options: FileReadOptions): Promise<FileHistory | undefined> {
  const { signal, maxTransferBytes = maxTransportBytes, ...selection } = options;
  if (signal.aborted) return Promise.reject(new PiHistoryFileError('limit'));
  const sdkEntry = pathToFileURL(join(piResolution().packageDir, 'dist', 'index.js')).href;
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath(), {
      workerData: {
        path,
        ...selection,
        sdkEntry,
        maxEntries: CHAT_HISTORY_LIMITS.scanEntries,
        maxTransferBytes: Math.min(maxTransferBytes, maxTransportBytes),
      },
      // Separate from the projected-text limit. One worker at a time can hold JSON escapes and parsing copies.
      resourceLimits: { maxOldGenerationSizeMb: 896 },
    });
    let result: FileReadResult | undefined;
    let failure: NodeJS.ErrnoException | undefined;
    const stop = () => {
      void worker.terminate();
    };
    signal.addEventListener('abort', stop, { once: true });
    worker.once('message', (message: FileReadResult) => {
      result = message;
    });
    worker.once('error', (error: NodeJS.ErrnoException) => {
      failure = error;
    });
    worker.once('exit', () => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted || failure?.code === 'ERR_WORKER_OUT_OF_MEMORY') reject(new PiHistoryFileError('limit'));
      else if (!result) reject(new PiHistoryFileError('storage'));
      else if (result.kind === 'read') {
        try {
          if (result.data.byteLength > maxTransportBytes) throw new PiHistoryFileError('limit');
          const decoded = deserialize(Buffer.from(result.data)) as FileHistory;
          if (signal.aborted) throw new PiHistoryFileError('limit');
          resolve(decoded);
        } catch (error) {
          reject(
            error instanceof PiHistoryFileError
              ? error
              : new PiHistoryFileError(error instanceof RangeError ? 'limit' : 'storage'),
          );
        }
      } else if (result.kind === 'missing') resolve(undefined);
      else reject(new PiHistoryFileError(result.kind));
    });
    if (signal.aborted) stop();
  });
}

/** Queue time and worker work share the caller deadline. A cancelled queued request allocates no worker. */
export function readHistoryFile(path: string, options: FileReadOptions): Promise<FileHistory | undefined> {
  const { signal } = options;
  if (signal.aborted || pending.size >= maxQueued) return Promise.reject(new PiHistoryFileError('limit'));
  return new Promise((resolve, reject) => {
    const cancel = () => {
      pending.delete(start);
      reject(new PiHistoryFileError('limit'));
    };
    const start = () => {
      signal.removeEventListener('abort', cancel);
      void Promise.resolve()
        .then(() => runWorker(path, options))
        .then(resolve, reject)
        .finally(() => {
          running = false;
          startNext();
        });
    };
    pending.add(start);
    signal.addEventListener('abort', cancel, { once: true });
    startNext();
  });
}
