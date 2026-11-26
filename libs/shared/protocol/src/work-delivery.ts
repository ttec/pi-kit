import { z } from 'zod';
import { PiToolContentSchema } from './activities';
import { InstanceIdSchema } from './environments';
import { QueueKindSchema } from './queue';
import type { ReviewBatch } from './review';
import type { ComposerChip } from './skills';
import {
  DeliveryStatusSchema,
  compareVoiceDateTimes,
  VOICE_CONTROL_MAX_BYTES,
  VoiceCapabilitiesSchema,
  VoiceContextFreeErrorSchema,
  VoiceDateTimeOutputSchema,
  VoiceGenerationSchema,
  VoiceIdSchema,
  VoiceRevisionSchema,
  VoiceThreadRefSchema,
  voiceCallSchema,
  voiceReplySchema,
  voiceTextSchema,
} from './voice-contract-core';
import { boundedVoiceJson, VOICE_JSON_MAX_DEPTH } from './voice-json';

// These are the legacy C-D v1 schemas. See doc/voice/contracts/Delivery Simplification Contract.md
// for the separate simplified successor; MS0 does not activate it or reinterpret stored v1 records.
export const WORK_DELIVERY_LIMITS = {
  textBytes: 64 * 1024,
  controlBytes: VOICE_CONTROL_MAX_BYTES,
  jsonMaxDepth: VOICE_JSON_MAX_DEPTH,
} as const;

export const WorkRequestIdSchema = z.uuid().meta({ id: 'WorkRequestId' });
export const WorkAttemptIdSchema = z.uuid().meta({ id: 'WorkAttemptId' });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = { requestId: WorkRequestIdSchema, threadRef: VoiceThreadRefSchema };
// ECMAScript TrimString is a nonblank check only; never trim the accepted input before storing or forwarding it.
const text = voiceTextSchema(WORK_DELIVERY_LIMITS.textBytes).refine(
  (value) => value.trim().length > 0,
  'Enter nonblank text.',
);

/** A lookup key for a host-issued confirmation, never consent supplied by the model. */
export const RetryConfirmationSchema = z
  .strictObject({
    confirmationId: z.uuid(),
    expectedDeliveryRevision: VoiceRevisionSchema,
  })
  .meta({ id: 'RetryConfirmation' });
export type RetryConfirmation = z.infer<typeof RetryConfirmationSchema>;

export const SendChatMessageParamsSchema = boundedVoiceJson(
  z.strictObject({
    target: z.union([z.literal('current'), VoiceThreadRefSchema]),
    requestId: WorkRequestIdSchema,
    text,
    /** Busy preference only; an idle target starts normally. Resolve current once before durable intake. */
    delivery: QueueKindSchema.default('steer'),
    retryConfirmation: RetryConfirmationSchema.optional(),
  }),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'SendChatMessageParams' });
export type SendChatMessageParams = z.infer<typeof SendChatMessageParamsSchema>;

const receipt = { receipt: z.literal('confirmed'), receiptAt: VoiceDateTimeOutputSchema };
const deliveryBase = { ...identity, deliveryRevision: VoiceRevisionSchema };
const safeFailure = z.enum(['CANCELLED_BEFORE_DELIVERY', 'SUPERSEDED', 'REJECTED', 'TARGET_UNAVAILABLE']);
/** This public projection does not report agent/tool success. A visible receipt is never downgraded by run failure. */
export const DeliveryResultSchema = boundedVoiceJson(
  z
    .union([
      z.strictObject({
        ...deliveryBase,
        ...receipt,
        status: DeliveryStatusSchema.extract(['unknown']),
        reason: z.literal('AWAITING_DISPATCH'),
        retry: z.literal('notNeeded'),
      }),
      z.strictObject({
        ...deliveryBase,
        ...receipt,
        status: DeliveryStatusSchema.extract(['queued']),
        queueAcceptedAt: VoiceDateTimeOutputSchema,
        retry: z.literal('notNeeded'),
      }),
      z.strictObject({
        ...deliveryBase,
        ...receipt,
        status: DeliveryStatusSchema.extract(['visible']),
        queueAcceptedAt: VoiceDateTimeOutputSchema.optional(),
        messageId: VoiceIdSchema,
        visibleAt: VoiceDateTimeOutputSchema,
        retry: z.literal('notNeeded'),
      }),
      z.strictObject({
        ...deliveryBase,
        ...receipt,
        status: DeliveryStatusSchema.extract(['failed']),
        queueAcceptedAt: VoiceDateTimeOutputSchema.optional(),
        reason: safeFailure,
        retry: z.enum(['sameIdAfterConfirmation', 'notNeeded']),
      }),
      z.strictObject({
        ...deliveryBase,
        ...receipt,
        status: DeliveryStatusSchema.extract(['unknown']),
        queueAcceptedAt: VoiceDateTimeOutputSchema.optional(),
        reason: z.enum(['REPLY_LOST', 'ATTEMPT_UNRESOLVED']),
        retry: z.literal('blockedUnknown'),
      }),
      z.strictObject({
        ...deliveryBase,
        receipt: z.literal('notConfirmed'),
        status: DeliveryStatusSchema.extract(['unknown']),
        reason: z.literal('REPLY_LOST'),
        retry: z.literal('blockedUnknown'),
      }),
    ])
    .superRefine((value, ctx) => {
      if (value.receipt !== 'confirmed') return;
      if (
        'queueAcceptedAt' in value &&
        value.queueAcceptedAt &&
        compareVoiceDateTimes(value.queueAcceptedAt, value.receiptAt) < 0
      )
        ctx.addIssue({
          code: 'custom',
          path: ['queueAcceptedAt'],
          message: 'Queue acceptance cannot precede durable receipt.',
        });
      if (
        value.status === 'visible' &&
        compareVoiceDateTimes(value.visibleAt, value.queueAcceptedAt ?? value.receiptAt) < 0
      )
        ctx.addIssue({
          code: 'custom',
          path: ['visibleAt'],
          message: 'Visibility cannot precede receipt or queue acceptance.',
        });
    }),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'DeliveryResult' });
export type DeliveryResult = z.infer<typeof DeliveryResultSchema>;

export const GetDeliveryStatusParamsSchema = z.strictObject(identity).meta({ id: 'GetDeliveryStatusParams' });
export const GetDeliveryStatusResultSchema = boundedVoiceJson(
  z.discriminatedUnion('found', [
    z.strictObject({ found: z.literal(true), delivery: DeliveryResultSchema }),
    // Absence may be issued only after access AND positive register continuity checks. Transport failure is an error.
    z.strictObject({ found: z.literal(false), ...identity }),
  ]),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'GetDeliveryStatusResult' });
export type GetDeliveryStatusResult = z.infer<typeof GetDeliveryStatusResultSchema>;

export const SendChatMessageCallSchema = boundedVoiceJson(
  voiceCallSchema('sendChatMessage', SendChatMessageParamsSchema),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'SendChatMessageCall' });
export const SendChatMessageReplySchema = boundedVoiceJson(
  voiceReplySchema(DeliveryResultSchema, VoiceContextFreeErrorSchema),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'SendChatMessageReply' });
export const GetDeliveryStatusCallSchema = boundedVoiceJson(
  voiceCallSchema('getDeliveryStatus', GetDeliveryStatusParamsSchema),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'GetDeliveryStatusCall' });
export const GetDeliveryStatusReplySchema = boundedVoiceJson(
  voiceReplySchema(GetDeliveryStatusResultSchema, VoiceContextFreeErrorSchema),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'GetDeliveryStatusReply' });

type WorkImage = NonNullable<z.infer<typeof PiToolContentSchema>['images']>[number];
type Immutable<T> = T extends readonly (infer Item)[]
  ? readonly Immutable<Item>[]
  : T extends object
    ? { readonly [Key in keyof T]: Immutable<T[Key]> }
    : T;
/**
 * Host-only intake after composer processing, before file/chip expansion. Not a plugin DTO.
 * The producer validates the actual boundary and durably stores the exact complete envelope, not only its hash.
 * Resolve current once; later repeats compare the original target and every envelope field, never re-resolve it.
 */
export type WorkIntakeEnvelope = Immutable<{
  requestId: z.infer<typeof WorkRequestIdSchema>;
  threadRef: z.infer<typeof VoiceThreadRefSchema>;
  text: string;
  images: WorkImage[];
  fileRefs: string[];
  chips: ComposerChip[];
  review?: ReviewBatch;
  options: { delivery: z.infer<typeof QueueKindSchema> };
}>;

/**
 * Prepared exactly once at PiAgent's existing handoff. Before any SDK invocation, the owner durably binds
 * the full artifact and its hash to intake; an authorized retry reuses these bytes, including expanded files/chips.
 * SDK input extensions can still transform the submitted object. Its actual append must be verified separately.
 * Normal rich inputs retain existing owner policies; these internal types impose no new legacy image limit.
 */
export type PreparedWorkIntent = Immutable<{
  intake: WorkIntakeEnvelope;
  intakeHash: string;
  artifact: { text: string; images: WorkImage[]; options: WorkIntakeEnvelope['options'] };
  artifactHash: string;
}>;

/** Shape evidence only. Neither parsing this observation nor a matching same-database epoch proves continuity. */
export const WorkContinuityObservationSchema = z
  .discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('witnessMatched'),
      ownerInstanceId: InstanceIdSchema,
      registerId: z.uuid(),
      witnessId: z.uuid(),
      witnessRevision: VoiceGenerationSchema,
    }),
    z.strictObject({ state: z.enum(['missing', 'mismatched', 'unprovable']), ownerInstanceId: InstanceIdSchema }),
  ])
  .meta({ id: 'WorkContinuityObservation' });
export type WorkContinuityObservation = z.infer<typeof WorkContinuityObservationSchema>;

/** Host-stored binding. callerId identifies the full authenticated scope (including plugin/chat/session/generation
 * for delegated calls), never a model-supplied principal or just a reusable plugin name.
 */
export const WorkRetryBindingSchema = z
  .strictObject({
    ...identity,
    ...RetryConfirmationSchema.shape,
    callerId: VoiceIdSchema,
    previousAttemptId: WorkAttemptIdSchema.nullable(),
  })
  .meta({ id: 'WorkRetryBinding' });
export type WorkRetryBinding = z.infer<typeof WorkRetryBindingSchema>;

const closedBeforeSdk = z.strictObject({
  state: z.literal('closedBeforeSdk'),
  attemptId: WorkAttemptIdSchema,
  fenceId: z.uuid(),
  nonacceptance: z.literal('noSdkInvocation'),
});
const neverClaimed = z.strictObject({
  state: z.literal('neverClaimed'),
  attemptId: z.null(),
  nonacceptance: z.literal('noSdkInvocation'),
});
/** The SDK ran input handling, but its exact queued object was excluded before delivery. */
const excludedFromSdkQueue = z.strictObject({
  state: z.literal('excludedFromSdkQueue'),
  attemptId: WorkAttemptIdSchema,
  fenceId: z.uuid(),
  nonacceptance: z.literal('noSdkDelivery'),
});
const nonacceptance = z.discriminatedUnion('state', [
  closedBeforeSdk,
  neverClaimed,
  z.strictObject({
    state: z.literal('absent'),
    attemptId: z.null(),
    nonacceptance: z.literal('continuousRegisterAbsence'),
  }),
]);
const sameTarget = (a: z.infer<typeof VoiceThreadRefSchema>, b: z.infer<typeof VoiceThreadRefSchema>) =>
  a.instanceId === b.instanceId && a.threadId === b.threadId;
/**
 * Cross-language consistency vector for independently verified host observations. This is NOT an admission API.
 * T17/T20 authenticate/lookup the confirmation, validate the external witness, fence the predecessor, and consume
 * confirmation+new-attempt atomically and idempotently. No parse, UUID, boolean or TS cast performs those actions.
 */
export const WorkRetryConsistencySchema = boundedVoiceJson(
  z
    .strictObject({
      observed: WorkRetryBindingSchema,
      confirmation: WorkRetryBindingSchema,
      continuity: WorkContinuityObservationSchema,
      previousAttempt: nonacceptance,
    })
    .superRefine((value, ctx) => {
      const { observed, confirmation, continuity, previousAttempt } = value;
      if (
        observed.callerId !== confirmation.callerId ||
        observed.requestId !== confirmation.requestId ||
        !sameTarget(observed.threadRef, confirmation.threadRef) ||
        observed.confirmationId !== confirmation.confirmationId ||
        observed.expectedDeliveryRevision !== confirmation.expectedDeliveryRevision ||
        observed.previousAttemptId !== confirmation.previousAttemptId
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['confirmation'],
          message: 'The confirmation must match the original caller, request, target, revision and attempt.',
        });
      }
      if (observed.previousAttemptId !== previousAttempt.attemptId)
        ctx.addIssue({
          code: 'custom',
          path: ['previousAttempt'],
          message: 'The closed attempt must match the observation.',
        });
      if (continuity.state !== 'witnessMatched' || continuity.ownerInstanceId !== observed.threadRef.instanceId)
        ctx.addIssue({
          code: 'custom',
          path: ['continuity'],
          message: 'Positive external register continuity is required for the original owner.',
        });
    }),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'WorkRetryConsistency' });

/** Actual producer result, never deserialized from external input. The receiver rechecks it in the committing transaction. */
export type WorkRetryVerification =
  | {
      readonly outcome: 'authorized';
      readonly binding: WorkRetryBinding;
      readonly newAttemptId: string;
      readonly consumption: 'first' | 'replay';
    }
  | {
      readonly outcome: 'blocked';
      readonly reason: 'unconfirmed' | 'bindingMismatch' | 'revisionChanged' | 'unsafeAttempt' | 'continuityUnproven';
    };

/** Actual witness owner result. Must validate an independent witness outside the receipt database rollback scope.
 * Missing/mismatched/unprovable continuity blocks intake, dispatch, recovered drain, absence claims and retry.
 * This cannot detect indistinguishable whole-host rollback. It is not a caller-supplied capability.
 */
export type WorkContinuityVerification =
  | {
      readonly outcome: 'continuous';
      readonly observation: Extract<WorkContinuityObservation, { state: 'witnessMatched' }>;
    }
  | { readonly outcome: 'blocked'; readonly reason: 'missing' | 'mismatched' | 'unprovable' };

/** Shape only; authenticated owner, freshness, C-D hash/version and operation checks remain the owner's obligation. */
export const WorkCapabilityObservationSchema = boundedVoiceJson(
  z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('advertised'), evidence: VoiceCapabilitiesSchema }),
    z.strictObject({ state: z.literal('unsupported'), reason: z.enum(['absent', 'blocked', 'versionMismatch']) }),
    z.strictObject({ state: z.literal('unverified'), reason: z.enum(['malformed', 'stale', 'unauthenticated']) }),
    z.strictObject({ state: z.literal('accessDenied') }),
    z.strictObject({ state: z.literal('unavailable') }),
  ]),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'WorkCapabilityObservation' });

const recordBase = { ...identity, deliveryRevision: VoiceRevisionSchema, receiptAt: VoiceDateTimeOutputSchema };
const claimed = { attemptId: WorkAttemptIdSchema, artifactHash: digest, claimId: z.uuid() };
// Historical durable outbox evidence survives dispatch and loss of live SDK queue ownership.
const outboxEvidence = { queueAcceptedAt: VoiceDateTimeOutputSchema.optional() };
/** Internal durable progression, kept separate from C-0's public status. All records still require trusted storage provenance. */
export const WorkDeliveryRecordSchema = boundedVoiceJson(
  z
    .discriminatedUnion('state', [
      z.strictObject({ ...recordBase, state: z.literal('received') }),
      z.strictObject({
        ...recordBase,
        state: z.literal('queued'),
        queueEntryId: z.uuid(),
        queueAcceptedAt: VoiceDateTimeOutputSchema,
      }),
      z.strictObject({ ...recordBase, ...claimed, ...outboxEvidence, state: z.literal('dispatching') }),
      z.strictObject({
        ...recordBase,
        ...claimed,
        state: z.literal('sdkQueued'),
        queueEntryId: z.uuid(),
        queueAcceptedAt: VoiceDateTimeOutputSchema,
        sdkAcceptedAt: VoiceDateTimeOutputSchema,
      }),
      z.strictObject({ ...recordBase, ...claimed, ...outboxEvidence, state: z.literal('handled') }),
      z.strictObject({
        ...recordBase,
        ...claimed,
        ...outboxEvidence,
        state: z.literal('visible'),
        messageId: VoiceIdSchema,
        visibleAt: VoiceDateTimeOutputSchema,
        association: z.strictObject({
          kind: z.enum(['hostReceiptStore', 'authenticatedDurableLink']),
          proofId: VoiceIdSchema,
        }),
      }),
      z.strictObject({
        ...recordBase,
        ...outboxEvidence,
        state: z.literal('failed'),
        reason: safeFailure,
        nonacceptance: z.discriminatedUnion('state', [closedBeforeSdk, neverClaimed, excludedFromSdkQueue]),
      }),
      z.strictObject({
        ...recordBase,
        ...outboxEvidence,
        state: z.literal('unknown'),
        attemptId: WorkAttemptIdSchema,
        reason: z.literal('ATTEMPT_UNRESOLVED'),
      }),
    ])
    .superRefine((record, ctx) => {
      const queueAcceptedAt = 'queueAcceptedAt' in record ? record.queueAcceptedAt : undefined;
      if (queueAcceptedAt && compareVoiceDateTimes(queueAcceptedAt, record.receiptAt) < 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['queueAcceptedAt'],
          message: 'Persisted outbox acceptance cannot precede durable receipt.',
        });
      }
      if (record.state === 'sdkQueued' && compareVoiceDateTimes(record.sdkAcceptedAt, record.queueAcceptedAt) < 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['sdkAcceptedAt'],
          message: 'SDK acceptance cannot precede durable outbox acceptance.',
        });
      }
      if (record.state === 'failed' && record.nonacceptance.state === 'excludedFromSdkQueue') {
        if (!record.queueAcceptedAt)
          ctx.addIssue({
            code: 'custom',
            path: ['queueAcceptedAt'],
            message: 'Queue exclusion retains acceptance evidence.',
          });
        if (record.reason !== 'CANCELLED_BEFORE_DELIVERY' && record.reason !== 'SUPERSEDED')
          ctx.addIssue({
            code: 'custom',
            path: ['reason'],
            message: 'Queue exclusion proves cancellation or supersession.',
          });
      }
      if (
        record.state === 'visible' &&
        compareVoiceDateTimes(record.visibleAt, queueAcceptedAt ?? record.receiptAt) < 0
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['visibleAt'],
          message: 'Visibility cannot precede receipt or persisted outbox acceptance.',
        });
      }
    }),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'WorkDeliveryRecord' });
export type WorkDeliveryRecord = z.infer<typeof WorkDeliveryRecordSchema>;

/** Validates a projection's consistency, never the authenticity of receipt/append evidence. */
export const WorkDeliveryProjectionSchema = boundedVoiceJson(
  z
    .strictObject({ record: WorkDeliveryRecordSchema, delivery: DeliveryResultSchema })
    .superRefine(({ record, delivery }, ctx) => {
      const expected =
        record.state === 'queued' || record.state === 'sdkQueued'
          ? 'queued'
          : record.state === 'visible' || record.state === 'failed'
            ? record.state
            : 'unknown';
      if (
        record.requestId !== delivery.requestId ||
        !sameTarget(record.threadRef, delivery.threadRef) ||
        record.deliveryRevision !== delivery.deliveryRevision ||
        delivery.receipt !== 'confirmed' ||
        record.receiptAt !== delivery.receiptAt ||
        expected !== delivery.status
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Preserve the receiver identity, revision, receipt and evidenced status.',
        });
      }
      if (
        record.state === 'visible' &&
        (delivery.status !== 'visible' ||
          record.messageId !== delivery.messageId ||
          record.visibleAt !== delivery.visibleAt)
      )
        ctx.addIssue({ code: 'custom', message: 'Visibility requires the exact verified saved entry.' });
      if (record.state === 'received' && (delivery.status !== 'unknown' || delivery.reason !== 'AWAITING_DISPATCH'))
        ctx.addIssue({ code: 'custom', message: 'Durable intake alone does not prove queue acceptance.' });
      if (
        ['dispatching', 'handled', 'unknown'].includes(record.state) &&
        (delivery.status !== 'unknown' ||
          delivery.reason !== 'ATTEMPT_UNRESOLVED' ||
          delivery.retry !== 'blockedUnknown')
      )
        ctx.addIssue({
          code: 'custom',
          message: 'Possible SDK effects without append evidence remain unknown and cannot be reissued.',
        });
      const recordedQueueAt = 'queueAcceptedAt' in record ? record.queueAcceptedAt : undefined;
      const projectedQueueAt = 'queueAcceptedAt' in delivery ? delivery.queueAcceptedAt : undefined;
      if (recordedQueueAt !== projectedQueueAt)
        ctx.addIssue({
          code: 'custom',
          message: 'Project exactly the persisted outbox acceptance evidence, including its absence.',
        });
      if (record.state === 'failed' && (delivery.status !== 'failed' || record.reason !== delivery.reason))
        ctx.addIssue({ code: 'custom', message: 'Use the proved failure reason.' });
      if (
        record.state === 'failed' &&
        record.nonacceptance.state === 'excludedFromSdkQueue' &&
        (delivery.status !== 'failed' || delivery.retry !== 'notNeeded')
      )
        ctx.addIssue({ code: 'custom', message: 'Excluding a queued object does not authorize an SDK retry.' });
    }),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'WorkDeliveryProjection' });

/** Semantic vector only: the first confirmed receipt supersedes transport uncertainty. Thereafter require newer
 * authoritative receiver revisions for the same request/target and never downgrade verified visibility.
 */
export const WorkDeliveryAdvanceSchema = boundedVoiceJson(
  z
    .strictObject({ previous: DeliveryResultSchema, next: DeliveryResultSchema })
    .superRefine(({ previous, next }, ctx) => {
      const firstConfirmedReceipt = previous.receipt === 'notConfirmed' && next.receipt === 'confirmed';
      if (
        previous.requestId !== next.requestId ||
        !sameTarget(previous.threadRef, next.threadRef) ||
        (!firstConfirmedReceipt && next.deliveryRevision <= previous.deliveryRevision) ||
        (previous.status === 'visible' && (next.status !== 'visible' || previous.messageId !== next.messageId)) ||
        (previous.receipt === 'confirmed' && next.receipt !== 'confirmed')
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Advance only the same delivery to a newer revision without losing confirmed receipt or visibility.',
        });
      }
      if (previous.receipt === 'confirmed' && next.receipt === 'confirmed' && previous.receiptAt !== next.receiptAt)
        ctx.addIssue({ code: 'custom', message: 'The original receipt time is immutable.' });
      if (
        'queueAcceptedAt' in previous &&
        previous.queueAcceptedAt &&
        (!('queueAcceptedAt' in next) || previous.queueAcceptedAt !== next.queueAcceptedAt)
      )
        ctx.addIssue({
          code: 'custom',
          message: 'Preserve the observed durable outbox acceptance even after live queue ownership is lost.',
        });
      if (previous.status === 'visible' && next.status === 'visible' && previous.visibleAt !== next.visibleAt)
        ctx.addIssue({ code: 'custom', message: 'The verified visibility time is immutable.' });
    }),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'WorkDeliveryAdvance' });
