import { createHash } from 'node:crypto';
import {
  SessionStatusViewSchema,
  VoiceEndSessionParamsSchema,
  VoiceFinishSessionParamsSchema,
  VoiceFinishSessionResultSchema,
  VoicePluginConfigSnapshotSchema,
  VoicePluginPolicyInputSchema,
  VoiceRevisionSchema,
  VoiceStartSessionParamsSchema,
  VoiceTakeoverBindingSchema,
  VOICE_SESSION_LIMITS,
} from '@pi-kit/protocol';
import { z } from 'zod';

export const voiceSessionPolicySchema = VoicePluginPolicyInputSchema.extend({
  endingSeconds: z
    .number()
    .int()
    .min(VOICE_SESSION_LIMITS.endingSeconds.min)
    .max(VOICE_SESSION_LIMITS.endingSeconds.max)
    .default(VOICE_SESSION_LIMITS.endingSeconds.default),
});
export const sessionRecordSchema = z.strictObject({
  status: SessionStatusViewSchema,
  surfaceId: VoiceStartSessionParamsSchema.shape.surfaceId,
  startId: z.uuid(),
  config: VoicePluginConfigSnapshotSchema,
  fixedConfigHash: z.string().regex(/^[a-f0-9]{64}$/),
  policy: voiceSessionPolicySchema,
  startDeadline: VoiceRevisionSchema,
  leaseUntil: VoiceRevisionSchema,
  lastHeartbeatAt: VoiceRevisionSchema.optional(),
  end: VoiceEndSessionParamsSchema.extend({ deadline: VoiceRevisionSchema }).optional(),
  replacementStartId: z.uuid().optional(),
  finishClaim: VoiceFinishSessionParamsSchema.optional(),
  finish: VoiceFinishSessionResultSchema.optional(),
});
export type SessionRecord = z.infer<typeof sessionRecordSchema>;
export const startRecordSchema = z.strictObject({
  request: VoiceStartSessionParamsSchema.omit({ takeover: true }),
  config: VoicePluginConfigSnapshotSchema,
  policy: voiceSessionPolicySchema,
  sessionId: z.uuid().optional(),
  outgoingSessionId: z.uuid().optional(),
  abandoned: z.boolean().default(false),
  surfaceAdmission: z
    .strictObject({
      id: z.uuid(),
      predecessorSessionId: z.uuid().optional(),
      expiresAt: VoiceRevisionSchema,
      released: z.boolean(),
    })
    .optional(),
});
export type StartRecord = z.infer<typeof startRecordSchema>;
export const challengeRecordSchema = VoiceTakeoverBindingSchema;

/** Immutable plugin/profile/schema/fixed configuration identity; mutable settings are excluded. */
export function fixedVoiceConfigHash(config: z.infer<typeof VoicePluginConfigSnapshotSchema>): string {
  const { pluginId, profileId, configSchemaVersion, fixedConfig } = config;
  return createHash('sha256')
    .update(
      JSON.stringify({ pluginId, profileId, configSchemaVersion, fixedConfig }, (_key, value: unknown) =>
        value !== null && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : value,
      ),
    )
    .digest('hex');
}

export function nextVoiceCounter(current: number): number {
  return VoiceRevisionSchema.parse(current + 1);
}
