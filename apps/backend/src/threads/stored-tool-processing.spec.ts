import { expect, it } from 'vitest';
import { HistoryBudget } from './history-budget';
import { runHistoryJob } from './history-processing';
import { encodeHistoryPatterns } from './history-processing-jobs';

const pathological = {
  original: 'a'.repeat(26),
  offset: 0,
  patterns: encodeHistoryPatterns([{ kind: 'configured', pattern: /(a+)+b/g }]),
};

it('keeps the backend responsive and terminates catastrophic stored-output redaction', async () => {
  const reading = runHistoryJob('storedToolChunk', pathological, new HistoryBudget(500));
  const rejected = expect(reading).rejects.toMatchObject({ code: 'HISTORY_LIMIT_EXCEEDED' });
  const heartbeat = new Promise((resolve) => setImmediate(() => resolve('responsive')));
  expect(await Promise.race([heartbeat, reading.catch(() => 'expired')])).toBe('responsive');
  await rejected;
});

it('cancels queued tool chunks on their original budget and recovers the worker slot', async () => {
  const active = runHistoryJob('storedToolChunk', pathological, new HistoryBudget(500));
  const queued = runHistoryJob(
    'storedToolChunk',
    { original: 'queued', offset: 0, patterns: [] },
    new HistoryBudget(25),
  );
  expect(await Promise.allSettled([active, queued])).toMatchObject([
    { status: 'rejected', reason: { code: 'HISTORY_LIMIT_EXCEEDED' } },
    { status: 'rejected', reason: { code: 'HISTORY_LIMIT_EXCEEDED' } },
  ]);
  await expect(
    runHistoryJob('storedToolChunk', { original: 'fresh', offset: 0, patterns: [] }, new HistoryBudget()),
  ).resolves.toEqual({ text: 'fresh', nextOffset: 5, complete: true });
});

it('preserves composed masks and original offsets through the worker transfer', async () => {
  await expect(
    runHistoryJob(
      'storedToolChunk',
      {
        original: '😀 secret tail',
        offset: 4,
        patterns: encodeHistoryPatterns([
          { kind: 'first', pattern: /secret/g },
          { kind: 'second', pattern: /first/g },
        ]),
      },
      new HistoryBudget(),
    ),
  ).resolves.toEqual({ text: '[redacted [redacted second]] tail', nextOffset: 13, complete: true });
});
