import { describe, expect, it } from 'vitest';
import { mergeQueue, QueueSnapshotSchema, QueueTargetSchema, queueItems, readQueueSnapshot } from './queue';
describe('ordinary Work queue', () => {
  it('joins steering then follow-ups in delivery order', () => {
    expect(mergeQueue({ steering: ['a', 'b'], followUp: ['c'] })).toEqual({ kind: 'steer', text: 'a\n\nb\n\nc' });
  });
  it('keeps follow-up-only queues and empty queues', () => {
    expect(mergeQueue({ steering: [], followUp: ['x', 'y'] })).toEqual({ kind: 'followUp', text: 'x\n\ny' });
    expect(mergeQueue({ steering: [], followUp: [] })).toBeUndefined();
  });
  it('preserves ordinary positional targets and repeated text', () => {
    const queue = { steering: ['same'], followUp: ['same'] };
    expect(QueueSnapshotSchema.parse(queue)).toEqual(queue);
    const target = { kind: 'steer', index: 0, text: 'same' };
    expect(QueueTargetSchema.parse(target)).toEqual(target);
    expect(queueItems(queue)).toEqual([target, { kind: 'followUp', index: 0, text: 'same' }]);
  });
  it('keeps unsupported historical metadata display-only until refreshed', () => {
    expect(readQueueSnapshot({ steering: ['saved'], followUp: [], tracked: {} })).toEqual({
      steering: ['saved'],
      followUp: [],
      editingBlocked: true,
    });
    expect(readQueueSnapshot({ steering: ['live'], followUp: [] })).toEqual({ steering: ['live'], followUp: [] });
  });
});
