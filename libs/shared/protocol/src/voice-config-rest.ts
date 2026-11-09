import { z } from 'zod';
import { ProjectRefSchema } from './environments';
import {
  VOICE_CONTROL_MAX_BYTES,
  VoiceChatRefSchema,
  VoiceGenerationSchema,
  VoiceIdSchema,
} from './voice-contract-core';
import { boundedVoiceJson } from './voice-json';
import { VoicePluginIdSchema, VoiceSettingsFrameMessageSchema, VoiceSettingsHostMessageSchema } from './voice-plugin';

const profile = {
  pluginId: VoicePluginIdSchema,
  profileId: VoicePluginIdSchema,
  configSchemaVersion: VoiceGenerationSchema,
};
const locale = { uiLanguage: z.enum(['en', 'de']) };
/** Local owner selections, never supplied by the isolated editor. Revisions and edit identity belong to the server. */
export const VoiceConfigOpenSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('create'),
      projectRef: ProjectRefSchema,
      title: VoiceIdSchema,
      ...profile,
      ...locale,
      useDefaults: z.boolean(),
    }),
    z.strictObject({ kind: z.literal('edit'), voiceChatRef: VoiceChatRefSchema, ...locale }),
    z.strictObject({ kind: z.literal('defaults'), instanceId: z.uuid(), ...profile, ...locale }),
  ])
  .meta({ id: 'VoiceConfigOpen' });
export type VoiceConfigOpen = z.infer<typeof VoiceConfigOpenSchema>;

const handle = z.string().regex(/^[a-f0-9]{64}$/);
// Request redaction must not mark the returned opaque handle as write-only in generated response models.
const requestHandle = handle.meta({ secret: true });
export const VoiceConfigHandleSchema = z.strictObject({ handle: requestHandle }).meta({ id: 'VoiceConfigHandle' });
export type VoiceConfigHandle = z.infer<typeof VoiceConfigHandleSchema>;
export const VoiceConfigCandidateSchema = boundedVoiceJson(
  VoiceSettingsFrameMessageSchema.out.options[2].shape.payload,
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'VoiceConfigCandidate', secret: true });
export const VoiceConfigSaveSchema = z
  .strictObject({
    handle: requestHandle,
    operationId: z.uuid(),
    candidate: VoiceConfigCandidateSchema,
  })
  .meta({ id: 'VoiceConfigSave' });
export type VoiceConfigSave = z.infer<typeof VoiceConfigSaveSchema>;

export const VoiceConfigResultSchema = boundedVoiceJson(
  z.discriminatedUnion('type', [
    VoiceSettingsHostMessageSchema.out.options[4].pick({ type: true, payload: true }),
    VoiceSettingsHostMessageSchema.out.options[5].pick({ type: true, payload: true }),
    VoiceSettingsHostMessageSchema.out.options[6].pick({ type: true, payload: true }),
  ]),
  VOICE_CONTROL_MAX_BYTES,
).meta({ id: 'VoiceConfigResult' });
export const VoiceConfigSavedSchema = z
  .strictObject({
    operationId: z.uuid(),
    result: VoiceConfigResultSchema,
    voiceChatRef: VoiceChatRefSchema.optional(),
  })
  .meta({ id: 'VoiceConfigSaved' });
export type VoiceConfigSaved = z.infer<typeof VoiceConfigSavedSchema>;
export const VoiceConfigOpenedSchema = z
  .strictObject({
    handle,
    resourceId: VoicePluginIdSchema,
    expiresAt: z.number().int().nonnegative(),
    init: boundedVoiceJson(VoiceSettingsHostMessageSchema.out.options[0].shape.payload, VOICE_CONTROL_MAX_BYTES),
    completed: VoiceConfigSavedSchema.optional(),
  })
  .meta({ id: 'VoiceConfigOpened' });
export type VoiceConfigOpened = z.infer<typeof VoiceConfigOpenedSchema>;
export const VoiceConfigClosedSchema = z.strictObject({ closed: z.literal(true) }).meta({ id: 'VoiceConfigClosed' });
