import { createHash } from 'node:crypto';
import {
  ComposerChipSchema,
  PiToolContentSchema,
  QueueKindSchema,
  ReviewCommentSchema,
  SessionRefSchema,
  VoiceThreadRefSchema,
  WorkRequestIdSchema,
  type PreparedWorkIntent,
  type WorkIntakeEnvelope,
  type WorkRetryBinding,
} from '@pi-kit/protocol';
import { z } from 'zod';
import { canonicalVoiceJson } from './voice-conversation-records';

export class WorkDeliveryRejected extends Error {
  constructor(
    readonly code:
      | 'ID_CONFLICT'
      | 'REVISION_CONFLICT'
      | 'REGISTER_UNAVAILABLE'
      | 'NOT_FOUND'
      | 'UNSAFE_ATTEMPT'
      | 'UNCONFIRMED_RETRY'
      | 'TOMBSTONED'
      | 'SHUTTING_DOWN'
      | 'CONTINUATION_CANCELLED',
  ) {
    super(code);
  }
}

/** Host-only consent. The issuer must load originalIntake from durable sender authority, never echo caller input. */
export type WorkRetryConsent =
  | { mode: 'received'; binding: WorkRetryBinding }
  | { mode: 'absent'; binding: WorkRetryBinding; originalIntake: WorkIntakeEnvelope };

export interface ReceiverScope {
  readonly actor: string;
  readonly requestId: string;
  readonly threadRef: WorkIntakeEnvelope['threadRef'];
}

export type WorkGuard<S> = (scope: Readonly<S>) => true;
export interface VerifiedOriginal {
  readonly intake: WorkIntakeEnvelope;
  readonly assertOriginal: WorkGuard<ReceiverScope & { originalIntake: WorkIntakeEnvelope }>;
}
export type RetryScope = ReceiverScope & { binding: WorkRetryBinding };
export type PendingProofScope = RetryScope & {
  mode: 'received' | 'absent';
  originalIntake: WorkIntakeEnvelope;
  deadline: number;
};

export const receiverScopeSchema = z.strictObject({
  actor: z.string().min(1),
  requestId: WorkRequestIdSchema,
  threadRef: VoiceThreadRefSchema,
});

/** Read-only host guards must affirm synchronously. They receive a detached snapshot of the exact checked scope. */
export function assertWorkGuard<S>(guard: WorkGuard<S>, scope: S): void {
  let result: unknown;
  try {
    result = guard(structuredClone(scope));
    if (result === true) return;
  } catch (error) {
    result = error;
  }
  // Observe rejected promises and thenables without allowing their result to authorize the transaction.
  if ((typeof result === 'object' && result !== null) || typeof result === 'function') {
    void new Promise<unknown>((resolve) => resolve(result)).catch(() => undefined);
  }
  throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
}

const images = z.array(PiToolContentSchema.shape.images.unwrap().element.strict());
const options = z.strictObject({ delivery: QueueKindSchema });
export const workIntakeSchema = z.strictObject({
  requestId: WorkRequestIdSchema,
  threadRef: VoiceThreadRefSchema,
  text: z.string(),
  images,
  fileRefs: z.array(z.string()),
  chips: z.array(ComposerChipSchema.strict()),
  review: z.strictObject({ comments: z.array(ReviewCommentSchema.strict()).min(1).max(200) }).optional(),
  options,
});
export const workArtifactSchema = z.strictObject({ text: z.string(), images, options });
export const workOriginalSchema = z.strictObject({
  callerId: z.string().min(1),
  selectedTarget: z.union([z.literal('current'), VoiceThreadRefSchema]),
});
export type WorkOriginal = z.infer<typeof workOriginalSchema>;

export const workSenderSchema = z.strictObject({
  original: workOriginalSchema,
  authority: z.strictObject({
    session: SessionRefSchema,
    surfaceId: z.string().min(1),
    pluginId: z.string().min(1),
    fixedConfigHash: z.string().min(1),
  }),
});

/** Reject non-JSON host values instead of silently discarding fields during canonical encoding. */
export function workJson(value: unknown): string {
  const ancestors = new Set<object>();
  const visit = (entry: unknown, depth: number): void => {
    if (depth > 64) throw new Error('Work input exceeds JSON nesting depth.');
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return;
    if (typeof entry === 'number' && Number.isFinite(entry)) return;
    if (typeof entry !== 'object' || ancestors.has(entry)) throw new Error('Work input must be JSON.');
    if (
      !Array.isArray(entry) &&
      Object.getPrototypeOf(entry) !== Object.prototype &&
      Object.getPrototypeOf(entry) !== null
    )
      throw new Error('Work input must be plain JSON.');
    if (Object.getOwnPropertySymbols(entry).length) throw new Error('Work input must be JSON.');
    if (
      Array.isArray(entry) &&
      (Object.keys(entry).length !== entry.length ||
        Object.keys(entry).some((key) => !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= entry.length))
    )
      throw new Error('Work arrays must be dense JSON arrays.');
    ancestors.add(entry);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(entry))) {
      if (Array.isArray(entry) && key === 'length') continue;
      if (!descriptor.enumerable || !('value' in descriptor)) throw new Error('Work input must contain JSON values.');
      visit(descriptor.value, depth + 1);
    }
    ancestors.delete(entry);
  };
  visit(value, 0);
  return canonicalVoiceJson(value);
}

export function parseWorkIntake(input: unknown): WorkIntakeEnvelope {
  workJson(input);
  return workIntakeSchema.parse(input);
}
export const workHash = (canonical: string): string => createHash('sha256').update(canonical).digest('hex');

export function prepareWorkIntent(intake: WorkIntakeEnvelope, artifact: unknown): PreparedWorkIntent {
  workJson(artifact);
  const parsed = workArtifactSchema.parse(artifact);
  if (parsed.options.delivery !== intake.options.delivery) throw new WorkDeliveryRejected('ID_CONFLICT');
  return { intake, intakeHash: workHash(workJson(intake)), artifact: parsed, artifactHash: workHash(workJson(parsed)) };
}
