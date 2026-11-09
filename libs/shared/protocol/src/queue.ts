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

/** One message of the queue, as a row of the bar. */
export interface QueueItem {
  kind: QueueKind;
  /** Position inside its own list (steering and follow-ups are numbered separately). */
  index: number;
  text: string;
  stable?: StableQueueTarget;
  editingBlocked?: true;
}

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

/** Identifies tracked rows in mixed queues without inferring identity from identical text. */
const TrackedQueueRowsSchema = z
  .object({ steering: z.array(z.uuid().nullable()), followUp: z.array(z.uuid().nullable()) })
  .meta({ id: 'TrackedQueueRows' });

const queueTexts = z.object({
  steering: z.array(z.string()),
  followUp: z.array(z.string()),
});
const queueSnapshotFields = queueTexts.extend({
  tracked: TrackedQueueSnapshotSchema.optional(),
  trackedRows: TrackedQueueRowsSchema.optional(),
  editingBlocked: z.literal(true).optional(),
});
export const QueueSnapshotSchema = queueSnapshotFields
  .refine((queue) => {
    const tracked = Object.hasOwn(queue, 'tracked') || Object.hasOwn(queue, 'trackedRows');
    if (Object.hasOwn(queue, 'editingBlocked')) return queue.editingBlocked === true && !tracked;
    return !tracked || !!trackedTargets(queue);
  }, 'Tracked rows must align with the queue or editing must be blocked without identity.')
  .meta({ id: 'QueueSnapshot' });
export type QueueSnapshot = z.infer<typeof QueueSnapshotSchema>;

export function hasQueueEvidence(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    ['tracked', 'trackedRows', 'editingBlocked'].some((key) => Object.hasOwn(value, key))
  );
}

/** An invalid or out-of-scope projection keeps display text without offering positional targets. */
export function readQueueSnapshot(value: unknown, scope?: Partial<StableQueueTarget['threadRef']>): QueueSnapshot {
  const parsed = QueueSnapshotSchema.safeParse(value);
  if (parsed.success) {
    const ref = parsed.data.tracked?.threadRef;
    if (
      !ref ||
      ((!scope?.threadId || ref.threadId === scope.threadId) &&
        (!scope?.instanceId || ref.instanceId === scope.instanceId))
    )
      return parsed.data;
  }
  const display = queueTexts.safeParse(value);
  return { ...(display.success ? display.data : { steering: [], followUp: [] }), editingBlocked: true };
}

/** Uses a separate route so an older backend cannot execute a tracked edit as a legacy action. */
export const TrackedQueueEditSchema = boundedVoiceJson(
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.enum(['promote', 'remove', 'clear', 'merge']), target: StableQueueTargetSchema }),
    z.strictObject({
      kind: z.literal('replace'),
      target: StableQueueTargetSchema,
      text: voiceTextSchema(64 * 1024).refine((value) => value.trim().length > 0, 'Enter nonblank text.'),
    }),
  ]),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'TrackedQueueEdit' });
export type TrackedQueueEdit = z.infer<typeof TrackedQueueEditSchema>;

function trackedTargets(queue: z.infer<typeof queueSnapshotFields>): Map<string, StableQueueTarget> | undefined {
  const { tracked, trackedRows } = queue;
  if (!tracked || !trackedRows || tracked.entries.length === 0) return;
  const entries = new Map(tracked.entries.map((entry) => [entry.queueEntryId, entry]));
  const targets = new Map<string, StableQueueTarget>();
  for (const key of ['steering', 'followUp'] as const) {
    if (queue[key].length !== trackedRows[key].length) return;
    for (const [index, id] of trackedRows[key].entries()) {
      if (id === null) continue;
      const entry = entries.get(id);
      if (!entry || entry.text !== queue[key][index] || entry.kind !== (key === 'steering' ? 'steer' : 'followUp'))
        return;
      entries.delete(id);
      targets.set(id, { queueEntryId: id, threadRef: tracked.threadRef, expectedRevision: tracked.revision });
    }
  }
  return entries.size === 0 ? targets : undefined;
}

export function queueItems(queue: QueueSnapshot): QueueItem[] {
  const verified = readQueueSnapshot(queue);
  const targets = trackedTargets(verified);
  const rows = (key: 'steering' | 'followUp', kind: QueueKind) =>
    verified[key].map((text, index): QueueItem => {
      const id = verified.trackedRows?.[key][index];
      const stable = id ? targets?.get(id) : undefined;
      return {
        kind,
        index,
        text,
        ...(stable ? { stable } : {}),
        ...(verified.editingBlocked ? { editingBlocked: true } : {}),
      };
    });
  return [...rows('steering', 'steer'), ...rows('followUp', 'followUp')];
}

/**
 * What `merge` queues instead of the whole queue: every text in delivery order, joined by blank lines, as one steer. A queue of
 * follow-ups only stays a follow-up (nothing in it was asked to interrupt the turn).
 */
export function mergeQueue(queue: QueueSnapshot): { kind: QueueKind; text: string } | undefined {
  const texts = [...queue.steering, ...queue.followUp];
  if (texts.length === 0) return undefined;
  return { kind: queue.steering.length > 0 ? 'steer' : 'followUp', text: texts.join('\n\n') };
}
