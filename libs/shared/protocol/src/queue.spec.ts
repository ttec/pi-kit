import { describe, expect, it } from 'vitest';
import {
  mergeQueue,
  QueueSnapshotSchema,
  QueueTargetSchema,
  queueItems,
  readQueueSnapshot,
  StableQueueTargetSchema,
  TrackedQueueSnapshotSchema,
} from './queue';

describe('mergeQueue', () => {
  it('joins steering then follow-ups into one steer, in delivery order', () => {
    expect(mergeQueue({ steering: ['a', 'b'], followUp: ['c'] })).toEqual({ kind: 'steer', text: 'a\n\nb\n\nc' });
  });
  it('keeps a queue of follow-ups a follow-up', () => {
    expect(mergeQueue({ steering: [], followUp: ['x', 'y'] })).toEqual({ kind: 'followUp', text: 'x\n\ny' });
  });
  it('has nothing to merge in an empty queue', () => {
    expect(mergeQueue({ steering: [], followUp: [] })).toBeUndefined();
  });
});

describe('tracked queue identity compatibility', () => {
  const threadRef = { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'thread' };
  const queueEntryId = '22222222-2222-4222-8222-222222222222';
  const entry = { queueEntryId, requestId: '33333333-3333-4333-8333-333333333333', kind: 'steer', text: 'same' };

  it('keeps legacy snapshots, positional targets and item mapping unchanged', () => {
    const queue = { steering: ['same'], followUp: ['same'] };
    expect(QueueSnapshotSchema.parse(queue)).toEqual(queue);
    const target = { kind: 'steer', index: 0, text: 'same' };
    expect(QueueTargetSchema.parse(target)).toEqual(target);
    expect(queueItems(queue)).toEqual([target, { kind: 'followUp', index: 0, text: 'same' }]);
  });

  it('requires stable identity and observed revision without positional fallback', () => {
    const target = { threadRef, queueEntryId, expectedRevision: 2 };
    expect(StableQueueTargetSchema.parse(target)).toEqual(target);
    expect(StableQueueTargetSchema.safeParse({ threadRef, kind: 'steer', index: 0, text: 'same' }).success).toBe(false);
    expect(StableQueueTargetSchema.safeParse({ ...target, expectedRevision: -1 }).success).toBe(false);
    expect(StableQueueTargetSchema.safeParse({ ...target, index: 0 }).success).toBe(false);
  });

  it('distinguishes identical text by identity and rejects duplicate stable IDs', () => {
    const snapshot = {
      threadRef,
      revision: 3,
      entries: [entry, { ...entry, queueEntryId: '44444444-4444-4444-8444-444444444444' }],
    };
    expect(TrackedQueueSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(TrackedQueueSnapshotSchema.safeParse({ ...snapshot, entries: [entry, entry] }).success).toBe(false);
  });

  it('preserves unverifiable own evidence as blocked display rather than a positional target', () => {
    const legacy = { steering: ['same'], followUp: [] };
    const tracked = { threadRef, revision: 3, entries: [entry] };
    const trackedRows = { steering: [queueEntryId], followUp: [] };
    const valid = { ...legacy, tracked, trackedRows };
    expect(readQueueSnapshot(valid, threadRef)).toEqual(valid);
    for (const queue of [
      { ...legacy, tracked: undefined },
      { ...legacy, trackedRows: null },
      { ...legacy, editingBlocked: false },
      { ...valid, editingBlocked: true },
    ]) {
      expect(readQueueSnapshot(queue)).toEqual({ ...legacy, editingBlocked: true });
    }
    expect(readQueueSnapshot(valid, { ...threadRef, threadId: 'other' })).toEqual({ ...legacy, editingBlocked: true });
    const incomplete = { ...legacy, tracked };
    expect(queueItems(incomplete as Parameters<typeof queueItems>[0])).toEqual([
      { kind: 'steer', index: 0, text: 'same', editingBlocked: true },
    ]);
  });
});
