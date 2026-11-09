import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import { expect, it } from 'vitest';
import { HistoryBudget } from './history-budget';
import { captureHistoryEntries, decodeHistoryTransfer, encodeHistoryTransfer } from './history-processing-transfer';
import { projectVisibleHistory } from './selected-branch';
import { WorkHistorySource } from './work-history-source.service';

const user = (content: string): PiSessionEntry => ({
  id: 'first',
  parentId: null,
  type: 'message',
  message: { role: 'user', content },
});
const source = new WorkHistorySource({} as never, {} as never, {} as never);

it('keeps the backend responsive and stops a history projection inside a catastrophic regex', async () => {
  const projection = Promise.resolve().then(() =>
    source.project([user('a'.repeat(26))], [{ kind: 'configured', pattern: /(a+)+b/g }], new HistoryBudget(500)),
  );
  const rejected = expect(projection).rejects.toMatchObject({ code: 'HISTORY_LIMIT_EXCEEDED' });
  const heartbeat = new Promise((resolve) => setImmediate(() => resolve('responsive')));
  const first = await Promise.race([heartbeat, projection.catch(() => 'expired')]);
  await rejected;
  expect(first).toBe('responsive');
});

it('preserves the existing visible projection and sequential redaction policy', async () => {
  const entries = [
    user('custom secret sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'),
    {
      id: 'note',
      parentId: 'first',
      type: 'custom_message',
      customType: 'fixture',
      display: true,
      content: 'custom secret',
      details: { runtimeOnly: () => 'omitted on disk' },
    },
  ];
  const patterns = [
    { kind: 'first', pattern: /custom secret/g, noTail: true, hints: ['custom'] },
    { kind: 'second', pattern: /redacted first/g },
  ];
  await expect(Promise.resolve(source.project(entries, patterns, new HistoryBudget()))).resolves.toEqual(
    projectVisibleHistory(entries, patterns),
  );
});

it('expires queued work on its own deadline and recovers capacity after terminating an active worker', async () => {
  const active = source.project(
    [user('a'.repeat(26))],
    [{ kind: 'configured', pattern: /(a+)+b/g }],
    new HistoryBudget(500),
  );
  const queued = source.project([user('queued')], [], new HistoryBudget(25));
  const results = await Promise.allSettled([active, queued]);
  expect(results).toMatchObject([
    { status: 'rejected', reason: { code: 'HISTORY_LIMIT_EXCEEDED' } },
    { status: 'rejected', reason: { code: 'HISTORY_LIMIT_EXCEEDED' } },
  ]);
  await expect(source.project([user('fresh')], [], new HistoryBudget())).resolves.toMatchObject([{ text: 'fresh' }]);
});

it('rejects input that exceeds the available transfer space', () => {
  const budget = new HistoryBudget();
  expect(() => encodeHistoryTransfer({ content: 'x'.repeat(1024) }, 1024, budget)).toThrow(
    expect.objectContaining({ code: 'HISTORY_LIMIT_EXCEEDED' }),
  );
});

it('rejects unsupported accessors without evaluating them', () => {
  let accesses = 0;
  const input = {
    get text() {
      return ++accesses === 1 ? 'measured' : 'unmeasured';
    },
  };
  const budget = new HistoryBudget();
  expect(() => encodeHistoryTransfer(input, 1024, budget)).toThrow(
    expect.objectContaining({ code: 'HISTORY_CORRUPT' }),
  );
  expect(accesses).toBe(0);
});

it('reuses an owned frozen prefix without skipping transfer admission', () => {
  const budget = new HistoryBudget();
  const message = { role: 'user', content: 'x'.repeat(2048) };
  const entries = captureHistoryEntries([{ ...user(''), message }], budget);
  message.content = 'edited';
  expect(Object.isFrozen(entries)).toBe(true);
  expect(Object.isFrozen(entries[0]['message'])).toBe(true);
  expect(() => encodeHistoryTransfer({ entries }, 1024, budget)).toThrow(
    expect.objectContaining({ code: 'HISTORY_LIMIT_EXCEEDED' }),
  );
  expect(decodeHistoryTransfer(encodeHistoryTransfer({ entries }, 8192, budget), budget)).toEqual({
    entries: [{ ...user('x'.repeat(2048)) }],
  });
});
