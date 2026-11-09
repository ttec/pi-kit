import { z } from 'zod';
import {
  VOICE_CONTROL_MAX_BYTES,
  VoiceRevisionSchema,
  VoiceThreadRefSchema,
  voiceTextSchema,
} from './voice-contract-core';
import { boundedVoiceJson } from './voice-json';

/**
 * pi's queue of messages that wait for the running turn: `steer` messages are delivered after the current
 * turn's tool calls, `followUp` messages after the run. The bar lists steering first, then follow-ups: the order pi delivers them in.
 */
export const QueueKindSchema = z.enum(['steer', 'followUp']);
export type QueueKind = z.infer<typeof QueueKindSchema>;

export const QueueSnapshotSchema = z
  .object({
    steering: z.array(z.string()),
    followUp: z.array(z.string()),
  })
  .meta({ id: 'QueueSnapshot' });
export type QueueSnapshot = z.infer<typeof QueueSnapshotSchema>;

/** One message of the queue, as a row of the bar. */
export interface QueueItem {
  kind: QueueKind;
  /** Position inside its own list (steering and follow-ups are numbered separately). */
  index: number;
  text: string;
}

export const queueItems = (queue: QueueSnapshot): QueueItem[] => [
  ...queue.steering.map((text, index): QueueItem => ({ kind: 'steer', index, text })),
  ...queue.followUp.map((text, index): QueueItem => ({ kind: 'followUp', index, text })),
];

/** `POST /threads/:id/queue/promote` and `.../remove`: the message is named by list, position and text, so a queue that moved on is not edited blindly. */
export const QueueTargetSchema = z
  .object({
    kind: QueueKindSchema,
    index: z.number().int().nonnegative(),
    text: z.string(),
  })
  .meta({ id: 'QueueTarget' });
export type QueueTarget = z.infer<typeof QueueTargetSchema>;

/** Opt-in tracked queue contracts. Legacy positional DTOs deliberately retain their existing behavior and shape.
 * T19 must reject positional edits that could clear/rebuild a tracked entry. Queue text/position is never a receipt.
 */
export const StableQueueTargetSchema = z
  .strictObject({
    threadRef: VoiceThreadRefSchema,
    queueEntryId: z.uuid(),
    expectedRevision: VoiceRevisionSchema,
  })
  .meta({ id: 'StableQueueTarget' });
export type StableQueueTarget = z.infer<typeof StableQueueTargetSchema>;

export const TrackedQueueEntrySchema = z
  .strictObject({
    queueEntryId: z.uuid(),
    requestId: z.uuid(),
    attemptId: z.uuid().optional(),
    kind: QueueKindSchema,
    text: voiceTextSchema(VOICE_CONTROL_MAX_BYTES, true),
  })
  .meta({ id: 'TrackedQueueEntry' });
export type TrackedQueueEntry = z.infer<typeof TrackedQueueEntrySchema>;

export const TrackedQueueSnapshotSchema = boundedVoiceJson(
  z
    .strictObject({
      threadRef: VoiceThreadRefSchema,
      revision: VoiceRevisionSchema,
      entries: z.array(TrackedQueueEntrySchema),
    })
    .refine(
      (value) => new Set(value.entries.map((entry) => entry.queueEntryId)).size === value.entries.length,
      'Queue entry IDs must be unique.',
    ),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'TrackedQueueSnapshot' });
export type TrackedQueueSnapshot = z.infer<typeof TrackedQueueSnapshotSchema>;

/**
 * What `merge` queues instead of the whole queue: every text in delivery order, joined by blank lines, as one steer. A queue of
 * follow-ups only stays a follow-up (nothing in it was asked to interrupt the turn).
 */
export function mergeQueue(queue: QueueSnapshot): { kind: QueueKind; text: string } | undefined {
  const texts = [...queue.steering, ...queue.followUp];
  if (texts.length === 0) return undefined;
  return { kind: queue.steering.length > 0 ? 'steer' : 'followUp', text: texts.join('\n\n') };
}
