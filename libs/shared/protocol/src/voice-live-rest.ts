import { z } from 'zod';
import { SessionRefSchema, SessionStatusViewSchema, VoiceChatRefSchema } from './voice-contract-core';
import {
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
