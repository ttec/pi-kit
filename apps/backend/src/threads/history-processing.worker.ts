import { parentPort, workerData } from 'node:worker_threads';
import { HistoryItemSchema, redactText } from '@pi-kit/protocol';
import { HistoryBudget } from './history-budget';
import { HistoryError } from './history-errors';
import type { HistoryJobReply } from './history-processing';
import { decodeHistoryPatterns, type HistoryJob, type HistoryProcessingJobs } from './history-processing-jobs';
import {
  decodeHistoryTransfer,
  encodeHistoryTransfer,
  HISTORY_JOB_TRANSFER_BYTES,
} from './history-processing-transfer';
import { projectVisibleHistory } from './selected-branch';
import { storedToolChunk } from './stored-tool-text';

const jobs: {
  [Job in HistoryJob]: (
    input: HistoryProcessingJobs[Job]['input'],
    budget: HistoryBudget,
  ) => HistoryProcessingJobs[Job]['output'];
} = {
  projectPresentation: ({ items, patterns }, budget) => {
    budget.check(items.length);
    const decoded = decodeHistoryPatterns(patterns);
    let bytes = 0;
    return items.map((source) => {
      budget.check();
      const item = HistoryItemSchema.parse(source);
      item.text = redactText(item.text, decoded).text;
      if (item.agent?.name) item.agent.name = redactText(item.agent.name, decoded).text;
      for (const output of item.toolOutputs ?? []) output.toolName = redactText(output.toolName, decoded).text;
      bytes += Buffer.byteLength(item.text);
      budget.check(0, bytes);
      return item;
    });
  },
  projectVisible: ({ entries, patterns }, budget) => {
    budget.check(entries.length);
    return projectVisibleHistory(entries, decodeHistoryPatterns(patterns), (bytes) => budget.check(0, bytes));
  },
  storedToolChunk: ({ original, offset, patterns }, budget) =>
    storedToolChunk(original, offset, decodeHistoryPatterns(patterns), budget),
};

function processJob<Job extends HistoryJob>(job: Job, data: ArrayBuffer, budget: HistoryBudget): ArrayBuffer {
  const input = decodeHistoryTransfer(data, budget) as HistoryProcessingJobs[Job]['input'];
  return encodeHistoryTransfer(jobs[job](input, budget), HISTORY_JOB_TRANSFER_BYTES, budget);
}

const request = workerData as { job: HistoryJob; data: ArrayBuffer; milliseconds: number };
try {
  const data = processJob(request.job, request.data, new HistoryBudget(request.milliseconds));
  parentPort?.postMessage({ ok: true, data } satisfies HistoryJobReply, [data]);
} catch (error) {
  const code =
    error instanceof HistoryError
      ? error.code
      : error instanceof RangeError
        ? 'HISTORY_LIMIT_EXCEEDED'
        : 'HISTORY_CORRUPT';
  parentPort?.postMessage({ ok: false, code } satisfies HistoryJobReply);
} finally {
  parentPort?.close();
}
