import { z } from 'zod';
import {
  SessionRefSchema,
  SessionStatusViewSchema,
  VoiceChatRefSchema,
  VoiceIdSchema,
  VoiceRevisionSchema,
} from './voice-contract-core';
import { CHAT_HISTORY_LIMITS } from './chat-history';
import {
  VoiceCaptionPresentationSchema,
  VoiceEndSessionCallSchema,
  VoiceSessionHeartbeatEventSchema,
  VoiceStartSessionCallSchema,
  VoiceSubmitTextCallSchema,
} from './voice-session';

const handle = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .meta({ secret: true });
export const VoiceSurfaceOpenSchema = z.strictObject({}).meta({ id: 'VoiceSurfaceOpen' });
export const VoiceSurfaceOpenedSchema = z
  .strictObject({
    surfaceId: z.uuid(),
    handle,
    expiresAt: z.number().int().nonnegative(),
  })
  .meta({ id: 'VoiceSurfaceOpened' });
export const VoiceLiveStartSchema = z
  .strictObject({ handle, call: VoiceStartSessionCallSchema })
  .meta({ id: 'VoiceLiveStart' });
export const VoiceLiveTextSchema = z
  .strictObject({ handle, session: SessionRefSchema, call: VoiceSubmitTextCallSchema })
  .meta({ id: 'VoiceLiveText' });
export const VoiceLiveEndSchema = z
  .strictObject({ handle, session: SessionRefSchema, call: VoiceEndSessionCallSchema })
  .meta({ id: 'VoiceLiveEnd' });
export const VoiceLiveHeartbeatSchema = z
  .strictObject({ handle, event: VoiceSessionHeartbeatEventSchema })
  .meta({ id: 'VoiceLiveHeartbeat' });
export const VoiceCaptionStreamSchema = z
  .strictObject({ handle, session: SessionRefSchema, afterSeq: VoiceRevisionSchema })
  .meta({ id: 'VoiceCaptionStream' });
export const VoiceCaptionHistoryRequestSchema = z
  .strictObject({
    handle,
    voiceChatRef: VoiceChatRefSchema,
    messageIds: z.array(VoiceIdSchema).max(CHAT_HISTORY_LIMITS.pageItems),
  })
  .meta({ id: 'VoiceCaptionHistoryRequest' });
export const VoiceCaptionHistorySchema = z
  .strictObject({
    items: z
      .array(
        z.strictObject({
          messageId: VoiceIdSchema,
          sessionId: z.uuid(),
          ...VoiceCaptionPresentationSchema.shape,
        }),
      )
      .max(CHAT_HISTORY_LIMITS.pageItems),
  })
  .meta({ id: 'VoiceCaptionHistory' });
export type VoiceCaptionHistory = z.infer<typeof VoiceCaptionHistorySchema>;
export const VoiceLiveStatusRequestSchema = z
  .strictObject({ handle, voiceChatRef: VoiceChatRefSchema })
  .meta({ id: 'VoiceLiveStatusRequest' });
export const VoiceLiveStatusSchema = z
  .strictObject({
    status: SessionStatusViewSchema.optional(),
    workTargetRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .meta({ id: 'VoiceLiveStatus' });
