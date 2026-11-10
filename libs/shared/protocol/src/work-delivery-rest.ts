import { z } from 'zod';
import { ComposerChipSchema } from './skills';
import { EnvironmentSchema, InstanceIdSchema } from './environments';
import { PiToolContentSchema } from './activities';
import { QueueKindSchema } from './queue';
import { ReviewCommentSchema } from './review';
import {
  SessionRefSchema,
  VoiceChatRefSchema,
  VoiceDateTimeOutputSchema,
  VoiceRevisionSchema,
  VoiceThreadRefSchema,
} from './voice-contract-core';
import { boundedVoiceJson } from './voice-json';
import { VoiceSurfaceOpenedSchema } from './voice-live-rest';
import {
  DeliveryResultSchema,
  GetDeliveryStatusCallSchema,
  GetDeliveryStatusParamsSchema,
  GetDeliveryStatusResultSchema,
  SendChatMessageCallSchema,
  WORK_DELIVERY_LIMITS,
  WorkRequestIdSchema,
  WorkRetryBindingSchema,
} from './work-delivery';

const workDeliveryOperation = z.enum(['run', 'status', 'peer', 'confirmation', 'voice']);
export const WorkDeliveryCapabilitySchema = z
  .discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('ready'),
      version: z.literal(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      operations: z.array(workDeliveryOperation).min(1).max(5),
    }),
    z.strictObject({ state: z.literal('blocked') }),
    z.strictObject({
      state: z.literal('unsupported'),
      reason: z.enum(['notConfigured', 'runtimeUnsupported']),
    }),
  ])
  .meta({ id: 'WorkDeliveryCapability' });
export type WorkDeliveryCapability = z.infer<typeof WorkDeliveryCapabilitySchema>;

export const WorkDeliveryEnvironmentSchema = EnvironmentSchema.extend({
  workDelivery: WorkDeliveryCapabilitySchema.optional(),
}).meta({ id: 'WorkDeliveryEnvironment' });

/** Exact normal composer intake, independent of runtime-generated stream state. */
export const WorkDeliveryIntakeSchema = z
  .strictObject({
    requestId: WorkRequestIdSchema,
    threadRef: VoiceThreadRefSchema,
    text: z.string(),
    images: z.array(PiToolContentSchema.shape.images.unwrap().element.strict()),
    fileRefs: z.array(z.string()),
    chips: z.array(ComposerChipSchema.strict()),
    review: z.strictObject({ comments: z.array(ReviewCommentSchema.strict()).min(1).max(200) }).optional(),
    options: z.strictObject({ delivery: QueueKindSchema }),
  })
  .meta({ id: 'WorkDeliveryIntake' });

export const WorkDeliveryRunSchema = z
  .strictObject({
    runId: z.uuid(),
    intake: WorkDeliveryIntakeSchema,
    presentation: z.strictObject({ a2uiCatalogAvailable: z.boolean() }).optional(),
  })
  .meta({ id: 'WorkDeliveryRun' });
export type WorkDeliveryRun = z.infer<typeof WorkDeliveryRunSchema>;

export const WorkDeliveryStreamEventSchema = z
  .looseObject({ type: z.string() })
  .meta({ id: 'WorkDeliveryStreamEvent' });

/** Only an authenticated workbench action can request or redeem a confirmation. */
export const WorkDeliveryConfirmRequestSchema = GetDeliveryStatusParamsSchema.extend({
  expectedDeliveryRevision: VoiceRevisionSchema,
}).meta({ id: 'WorkDeliveryConfirmRequest' });
export const WorkDeliveryRetrySchema = WorkRetryBindingSchema.omit({ callerId: true }).meta({
  id: 'WorkDeliveryRetry',
});
export const WorkDeliveryConfirmationSchema = WorkDeliveryRetrySchema.extend({
  expiresAt: VoiceDateTimeOutputSchema,
}).meta({ id: 'WorkDeliveryConfirmation' });

const peerActor = z.string().regex(/^[0-9a-f]{64}$/);
const peerTarget = { threadRef: VoiceThreadRefSchema };
const peerDelivery = { actor: peerActor, requestId: WorkRequestIdSchema, ...peerTarget };
export const WorkDeliveryPeerCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('capability') }),
  z.strictObject({ op: z.literal('target'), ...peerTarget }),
  z.strictObject({ op: z.literal('status'), ...peerDelivery }),
  z.strictObject({ op: z.literal('send'), ...peerDelivery, text: z.string(), delivery: QueueKindSchema }),
]);
export type WorkDeliveryPeerCommand = z.output<typeof WorkDeliveryPeerCommandSchema>;

export const WorkDeliveryPeerRequestSchema = boundedVoiceJson(
  z.strictObject({
    v: z.literal(1),
    callId: z.uuid(),
    deadline: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    command: WorkDeliveryPeerCommandSchema,
    proof: z.string().min(32).max(16384).meta({ secret: true }),
  }),
  WORK_DELIVERY_LIMITS.controlBytes,
).meta({ id: 'WorkDeliveryPeerRequest' });
export type WorkDeliveryPeerRequest = z.output<typeof WorkDeliveryPeerRequestSchema>;

export const WorkDeliveryPeerReplySchema = boundedVoiceJson(
  z.strictObject({
    v: z.literal(1),
    callId: z.uuid(),
    owner: InstanceIdSchema,
    result: z.discriminatedUnion('op', [
      z.strictObject({ op: z.literal('capability'), capability: WorkDeliveryCapabilitySchema }),
      z.strictObject({ op: z.literal('target'), ...peerTarget }),
      z.strictObject({ op: z.literal('status'), status: GetDeliveryStatusResultSchema }),
      z.strictObject({ op: z.literal('send'), delivery: DeliveryResultSchema }),
    ]),
  }),
  WORK_DELIVERY_LIMITS.controlBytes,
).meta({ id: 'WorkDeliveryPeerReply' });
export type WorkDeliveryPeerReply = z.output<typeof WorkDeliveryPeerReplySchema>;

const voiceWorkScope = { handle: VoiceSurfaceOpenedSchema.shape.handle, session: SessionRefSchema };
export const VoiceWorkDeliverySendSchema = boundedVoiceJson(
  z.strictObject({
    ...voiceWorkScope,
    call: SendChatMessageCallSchema,
  }),
  WORK_DELIVERY_LIMITS.controlBytes,
).meta({ id: 'VoiceWorkDeliverySend' });
export const VoiceWorkDeliveryStatusSchema = boundedVoiceJson(
  z.strictObject({
    ...voiceWorkScope,
    call: GetDeliveryStatusCallSchema,
  }),
  WORK_DELIVERY_LIMITS.controlBytes,
).meta({ id: 'VoiceWorkDeliveryStatus' });

export const VoiceWorkDeliverySavedStatusSchema = boundedVoiceJson(
  z.strictObject({ source: VoiceChatRefSchema, call: GetDeliveryStatusCallSchema }),
  WORK_DELIVERY_LIMITS.controlBytes,
).meta({ id: 'VoiceWorkDeliverySavedStatus' });
