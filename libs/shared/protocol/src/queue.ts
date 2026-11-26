import { z } from 'zod';

/**
 * pi's queue of messages that wait for the running turn: `steer` messages are delivered after the current
 * turn's tool calls, `followUp` messages after the run. The bar lists steering first, then follow-ups: the order pi delivers them in.
 */
export const QueueKindSchema = z.enum(['steer', 'followUp']);
export type QueueKind = z.infer<typeof QueueKindSchema>;

export const QueueSnapshotSchema = z
  .strictObject({
    steering: z.array(z.string()),
    followUp: z.array(z.string()),
    editingBlocked: z.literal(true).optional(),
  })
  .meta({ id: 'QueueSnapshot' });
export type QueueSnapshot = z.infer<typeof QueueSnapshotSchema>;

/** One message of the queue, as a row of the bar. */
export interface QueueItem {
  kind: QueueKind;
  /** Position inside its own list (steering and follow-ups are numbered separately). */
  index: number;
  text: string;
  editingBlocked?: true;
}

export const queueItems = (queue: QueueSnapshot): QueueItem[] => [
  ...queue.steering.map((text, index): QueueItem => ({
    kind: 'steer',
    index,
    text,
    ...(queue.editingBlocked ? { editingBlocked: true as const } : {}),
  })),
  ...queue.followUp.map((text, index): QueueItem => ({
    kind: 'followUp',
    index,
    text,
    ...(queue.editingBlocked ? { editingBlocked: true as const } : {}),
  })),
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

/**
 * What `merge` queues instead of the whole queue: every text in delivery order, joined by blank lines, as one steer. A queue of
 * follow-ups only stays a follow-up (nothing in it was asked to interrupt the turn).
 */
export function mergeQueue(queue: QueueSnapshot): { kind: QueueKind; text: string } | undefined {
  const texts = [...queue.steering, ...queue.followUp];
  if (texts.length === 0) return undefined;
  return { kind: queue.steering.length > 0 ? 'steer' : 'followUp', text: texts.join('\n\n') };
}

/** Invalid and unsupported historical metadata is display-only until an ordinary live snapshot arrives. */
export function readQueueSnapshot(value: unknown): QueueSnapshot {
  const parsed = QueueSnapshotSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const display = z.object({ steering: z.array(z.string()), followUp: z.array(z.string()) }).safeParse(value);
  return { ...(display.success ? display.data : { steering: [], followUp: [] }), editingBlocked: true };
}
