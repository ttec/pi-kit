import { z } from 'zod';
import { PiToolContentSchema } from './activities';
import { QueueKindSchema } from './queue';
import type { ReviewBatch } from './review';
import type { ComposerChip } from './skills';
import {
  VOICE_CONTROL_MAX_BYTES,
  VoiceContextFreeErrorSchema,
  VoiceRevisionSchema,
  VoiceThreadRefSchema,
  voiceTextSchema,
} from './voice-contract-core';
import { boundedVoiceJson, VOICE_JSON_MAX_DEPTH } from './voice-json';

// C-D v2: ordinary handoff observations; no execution or deduplication guarantee.
export const WORK_DELIVERY_LIMITS = {
  textBytes: 64 * 1024,
  controlBytes: VOICE_CONTROL_MAX_BYTES,
  jsonMaxDepth: VOICE_JSON_MAX_DEPTH,
} as const;

export const WorkRequestIdSchema = z.uuid().meta({ id: 'WorkRequestId' });
const identity = { requestId: WorkRequestIdSchema, threadRef: VoiceThreadRefSchema };
// ECMAScript TrimString is a nonblank check only; never trim the accepted input before storing or forwarding it.
const text = voiceTextSchema(WORK_DELIVERY_LIMITS.textBytes).refine(
  (value) => value.trim().length > 0,
  'Enter nonblank text.',
);

export const SendChatMessageParamsSchema = boundedVoiceJson(
  z.strictObject({
    target: z.union([z.literal('current'), VoiceThreadRefSchema]),
    requestId: WorkRequestIdSchema,
    text,
    delivery: QueueKindSchema.default('steer'),
  }),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'SendChatMessageParams' });
export type SendChatMessageParams = z.infer<typeof SendChatMessageParamsSchema>;
const deliveryBase = { ...identity, deliveryRevision: VoiceRevisionSchema };
export const DeliveryResultSchema = boundedVoiceJson(
  z.discriminatedUnion('status', [
    z.strictObject({ ...deliveryBase, status: z.literal('queued') }),
    z.strictObject({ ...deliveryBase, status: z.literal('submitted') }),
    z.strictObject({
      ...deliveryBase,
      status: z.literal('failed'),
      reason: z.enum(['REJECTED', 'TARGET_UNAVAILABLE', 'CANCELLED_BEFORE_DELIVERY']),
    }),
    z.strictObject({
      ...deliveryBase,
      status: z.literal('unknown'),
      reason: z.enum(['AWAITING_DISPATCH', 'REPLY_LOST', 'INTERRUPTED', 'OUTCOME_UNAVAILABLE']),
    }),
  ]),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'DeliveryResult' });
export type DeliveryResult = z.infer<typeof DeliveryResultSchema>;
export const GetDeliveryStatusParamsSchema = z.strictObject(identity).meta({ id: 'GetDeliveryStatusParams' });
export const GetDeliveryStatusResultSchema = boundedVoiceJson(
  z.discriminatedUnion('found', [
    z.strictObject({ found: z.literal(true), delivery: DeliveryResultSchema }),
    z.strictObject({ found: z.literal(false), ...identity }),
  ]),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'GetDeliveryStatusResult' });
export type GetDeliveryStatusResult = z.infer<typeof GetDeliveryStatusResultSchema>;
const call = <Op extends string, P extends z.ZodType>(op: Op, params: P) =>
  z.strictObject({ v: z.literal(2), callId: z.uuid(), op: z.literal(op), params });
const reply = <R extends z.ZodType>(result: R) =>
  z.discriminatedUnion('ok', [
    z.strictObject({ v: z.literal(2), callId: z.uuid(), ok: z.literal(true), result }),
    z.strictObject({ v: z.literal(2), callId: z.uuid(), ok: z.literal(false), error: VoiceContextFreeErrorSchema }),
  ]);
export const SendChatMessageCallSchema = boundedVoiceJson(
  call('sendChatMessage', SendChatMessageParamsSchema),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'SendChatMessageCall' });
export const SendChatMessageReplySchema = boundedVoiceJson(reply(DeliveryResultSchema), VOICE_CONTROL_MAX_BYTES).meta({
  id: 'SendChatMessageReply',
});
export const GetDeliveryStatusCallSchema = boundedVoiceJson(
  call('getDeliveryStatus', GetDeliveryStatusParamsSchema),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'GetDeliveryStatusCall' });
export const GetDeliveryStatusReplySchema = boundedVoiceJson(
  reply(GetDeliveryStatusResultSchema),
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
