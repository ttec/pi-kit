import { Worker } from 'node:worker_threads';
import type { HistoryBudget } from './history-budget';
import { HistoryError } from './history-errors';
import type { HistoryJob, HistoryProcessingJobs } from './history-processing-jobs';
import { historyProcessingWorkerPath } from './history-processing-location';
import {
  decodeHistoryTransfer,
  encodeHistoryTransfer,
  HISTORY_JOB_TRANSFER_BYTES,
} from './history-processing-transfer';

export type HistoryJobReply = { ok: true; data: ArrayBuffer } | { ok: false; code: HistoryError['code'] };

const maxQueued = 32;
const maxReservedBytes = 2 * HISTORY_JOB_TRANSFER_BYTES;
const pending = new Set<() => void>();
let active = false;
let reservedBytes = 0;

function startNext(): void {
  if (active || pending.size === 0) return;
  const [start] = pending;
  pending.delete(start);
  active = true;
  start();
}

function processJob(job: HistoryJob, data: ArrayBuffer, budget: HistoryBudget): Promise<unknown> {
  budget.check();
  const signal = budget.signal;
  return new Promise((resolve, reject) => {
    const worker = new Worker(historyProcessingWorkerPath, {
      workerData: { job, data, milliseconds: budget.remainingMilliseconds() },
      transferList: [data],
      resourceLimits: { maxOldGenerationSizeMb: 896 },
    });
    let reply: HistoryJobReply | undefined;
    let failure: NodeJS.ErrnoException | undefined;
    const abort = () => {
      void worker.terminate();
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', (message: HistoryJobReply) => {
      reply = message;
    });
    worker.once('error', (error: NodeJS.ErrnoException) => {
      failure = error;
    });
    worker.once('exit', () => {
      signal.removeEventListener('abort', abort);
      try {
        budget.check();
        if (failure?.code === 'ERR_WORKER_OUT_OF_MEMORY') throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
        if (!reply) throw new HistoryError('STORAGE_FAILED');
        if (!reply.ok) throw new HistoryError(reply.code);
        resolve(decodeHistoryTransfer(reply.data, budget));
      } catch (error) {
        reject(error);
      }
    });
    if (signal.aborted) abort();
  });
}

/** Run a host-defined operation with one active worker. Queueing never grants extra query time. */
export async function runHistoryJob<Job extends HistoryJob>(
  job: Job,
  input: HistoryProcessingJobs[Job]['input'],
  budget: HistoryBudget,
): Promise<HistoryProcessingJobs[Job]['output']> {
  budget.check();
  if (pending.size >= maxQueued) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
  const capacity = Math.min(HISTORY_JOB_TRANSFER_BYTES, maxReservedBytes - reservedBytes);
  const data = encodeHistoryTransfer(input, capacity, budget);
  const bytes = data.byteLength;
  reservedBytes += bytes;
  const signal = budget.signal;

  return new Promise((resolve, reject) => {
    const cancel = () => {
      pending.delete(start);
      reservedBytes -= bytes;
      reject(new HistoryError('HISTORY_LIMIT_EXCEEDED'));
    };
    const start = () => {
      signal.removeEventListener('abort', cancel);
      void Promise.resolve()
        .then(() => processJob(job, data, budget))
        .then(
          (result) => resolve(result as HistoryProcessingJobs[Job]['output']),
          (error: unknown) => {
            reject(error instanceof HistoryError ? error : new HistoryError('STORAGE_FAILED'));
          },
        )
        .finally(() => {
          reservedBytes -= bytes;
          active = false;
          startNext();
        });
    };
    pending.add(start);
    signal.addEventListener('abort', cancel, { once: true });
    startNext();
  });
}
