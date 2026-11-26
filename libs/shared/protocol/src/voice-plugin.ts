import { z } from 'zod';
import {
  VOICE_CONTROL_MAX_BYTES,
  VOICE_PROTOCOL_VERSION,
  VoiceChatRefSchema,
  VoiceErrorCodeSchema,
  VoiceFieldErrorSchema,
  VoiceGenerationSchema,
  VoiceIdSchema,
  VoiceRevisionSchema,
  voiceTextSchema,
} from './voice-contract-core';
import { boundedVoiceJson, VOICE_JSON_KEY_PATTERN, VOICE_JSON_MAX_DEPTH, voiceJsonValueSchema } from './voice-json';

const registrationId = VoiceIdSchema.regex(/^[A-Za-z][A-Za-z0-9._-]*$/);
export const VoicePluginIdSchema = registrationId;
const pluginIdentity = {
  pluginId: VoicePluginIdSchema,
  profileId: registrationId,
};

const profileRegistration = z
  .strictObject({
    profileId: registrationId,
    configSchemaVersion: VoiceGenerationSchema,
    candidateSchemaId: registrationId,
    canonicalSchemaId: registrationId,
  })
  .refine((profile) => profile.candidateSchemaId !== profile.canonicalSchemaId, {
    path: ['canonicalSchemaId'],
    message: 'Use separate component IDs for candidate and canonical configuration.',
  });

/** The host resolves the settings resource ID against the installed bundle. */
export const VoicePluginManifestSchema = z
  .strictObject({
    pluginId: VoicePluginIdSchema,
    pluginVersion: VoiceIdSchema,
    settingsResourceId: registrationId,
    profiles: z.array(profileRegistration).min(1).max(32),
  })
  .refine(
    ({ profiles }) =>
      new Set(profiles.map(({ profileId, configSchemaVersion }) => `${profileId}:${configSchemaVersion}`)).size ===
      profiles.length,
    { path: ['profiles'], message: 'Register each profile and configuration version once.' },
  )
  .meta({ id: 'VoicePluginManifest' });
export type VoicePluginManifest = z.infer<typeof VoicePluginManifestSchema>;

export const VOICE_PLUGIN_JSON_MAX_DEPTH = VOICE_JSON_MAX_DEPTH;

function boundedVoicePluginJson<Schema extends z.ZodType>(schema: Schema) {
  return boundedVoiceJson(schema, VOICE_CONTROL_MAX_BYTES);
}

const pluginConfig = z.record(VoiceIdSchema.regex(VOICE_JSON_KEY_PATTERN), voiceJsonValueSchema);

/** Shape at the generic boundary. The selected plugin supplies the strict field schema and defaults. */
const candidateConfig = z.strictObject({
  profileId: registrationId,
  fixedConfig: pluginConfig.optional(),
  mutableConfig: pluginConfig.optional(),
});
export const VoicePluginConfigCandidateSchema = boundedVoicePluginJson(candidateConfig).meta({
  id: 'VoicePluginConfigCandidate',
});
export type VoicePluginConfigCandidate = z.infer<typeof VoicePluginConfigCandidateSchema>;

const canonicalConfig = z.strictObject({
  profileId: registrationId,
  fixedConfig: pluginConfig,
  mutableConfig: pluginConfig,
});
export const VoicePluginConfigValuesSchema = boundedVoicePluginJson(canonicalConfig).meta({
  id: 'VoicePluginConfigValues',
});
export type VoicePluginConfigValues = z.infer<typeof VoicePluginConfigValuesSchema>;

export const VoicePluginConfigSnapshotSchema = boundedVoicePluginJson(
  canonicalConfig.extend({
    pluginId: VoicePluginIdSchema,
    configSchemaVersion: VoiceGenerationSchema,
    configRevision: VoiceRevisionSchema,
    provenance: z.strictObject({ pluginVersion: VoiceIdSchema, templateId: VoiceIdSchema.optional() }),
  }),
).meta({ id: 'VoicePluginConfigSnapshot' });
export type VoicePluginConfigSnapshot = z.infer<typeof VoicePluginConfigSnapshotSchema>;

type ConfigBinding = VoicePluginConfigValues & Pick<VoicePluginConfigSnapshot, 'pluginId' | 'configSchemaVersion'>;

/** Compare parsed, canonical values as JSON, with object order ignored and array order preserved. */
export function hasSameVoicePluginConfigBinding(saved: ConfigBinding, candidate: ConfigBinding): boolean {
  return (
    saved.pluginId === candidate.pluginId &&
    saved.profileId === candidate.profileId &&
    saved.configSchemaVersion === candidate.configSchemaVersion &&
    sortedJson(saved.fixedConfig) === sortedJson(candidate.fixedConfig)
  );
}

function sortedJson(value: VoicePluginConfigValues['fixedConfig']): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
      : item,
  );
}

/** The checkpoint format and revision are versioned separately from this ownership key. */
export const VoicePluginStoreIdentitySchema = z
  .strictObject({ voiceChatRef: VoiceChatRefSchema, ...pluginIdentity })
  .meta({ id: 'VoicePluginStoreIdentity' });
export type VoicePluginStoreIdentity = z.infer<typeof VoicePluginStoreIdentitySchema>;

const policyFields = {
  inactivitySeconds: z.number().int().min(30).max(3600),
  countdownSeconds: z.number().int().min(5).max(120),
  inactivityDisabled: z.literal(true).optional(),
};

export const VoicePluginPolicySchema = z.strictObject(policyFields).meta({ id: 'VoicePluginPolicy' });
export type VoicePluginPolicy = z.infer<typeof VoicePluginPolicySchema>;

/** Host-owned settings, bound for a session separately from provider configuration. */
export const VoicePluginPolicyInputSchema = z
  .strictObject({
    inactivitySeconds: policyFields.inactivitySeconds.default(120),
    countdownSeconds: policyFields.countdownSeconds.default(30),
    inactivityDisabled: policyFields.inactivityDisabled,
  })
  .meta({ id: 'VoicePluginPolicyInput' });
export type VoicePluginPolicyInput = z.input<typeof VoicePluginPolicyInputSchema>;

export const VoiceHostPreferencesSchema = z
  .strictObject({
    retentionDays: z.number().int().min(1).max(365).optional(),
    inactivity: z.union([policyFields.inactivitySeconds, z.literal('off')]).optional(),
    countdownSeconds: policyFields.countdownSeconds.optional(),
  })
  .meta({ id: 'VoiceHostPreferences' });
export type VoiceHostPreferences = z.infer<typeof VoiceHostPreferencesSchema>;

export function effectiveVoicePolicy(defaults: VoicePluginPolicy, override: VoiceHostPreferences): VoicePluginPolicy {
  const inactivity = override.inactivity;
  return {
    inactivitySeconds: typeof inactivity === 'number' ? inactivity : defaults.inactivitySeconds,
    countdownSeconds: override.countdownSeconds ?? defaults.countdownSeconds,
    ...(inactivity === 'off' || (inactivity === undefined && defaults.inactivityDisabled)
      ? { inactivityDisabled: true as const }
      : {}),
  };
}

export const VoicePluginSecretStatusSchema = boundedVoicePluginJson(
  z.record(registrationId, z.enum(['present', 'missing'])),
).meta({ id: 'VoicePluginSecretStatus' });
export type VoicePluginSecretStatus = z.infer<typeof VoicePluginSecretStatusSchema>;

export const VoicePluginSecretChangesSchema = boundedVoicePluginJson(
  z.record(
    registrationId,
    z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('keep') }),
      z.strictObject({
        action: z.literal('replace'),
        value: voiceTextSchema(VOICE_CONTROL_MAX_BYTES).meta({ secret: true, writeOnly: true }),
      }),
      z.strictObject({ action: z.literal('clear') }),
    ]),
  ),
).meta({ id: 'VoicePluginSecretChanges' });
export type VoicePluginSecretChanges = z.infer<typeof VoicePluginSecretChangesSchema>;

const initFields = {
  pluginId: VoicePluginIdSchema,
  uiLanguage: z.enum(['en', 'de']),
  configSchemaVersion: VoiceGenerationSchema,
  immutablePaths: z.array(voiceTextSchema(4096).regex(/^\/(?:[^~]|~[01])*$/u)),
  secretStatus: VoicePluginSecretStatusSchema,
  capabilities: z.array(z.enum(['options', 'secretChanges'])),
};
const draftValues = candidateConfig.partial({ profileId: true });
const init = z.union([
  z.strictObject({
    ...initFields,
    scope: z.literal('voiceChat'),
    mode: z.literal('create'),
    values: draftValues,
  }),
  z.strictObject({
    ...initFields,
    scope: z.literal('voiceChat'),
    mode: z.literal('edit'),
    expectedRevision: VoiceRevisionSchema,
    values: VoicePluginConfigValuesSchema,
  }),
  z.strictObject({
    ...initFields,
    scope: z.literal('pluginDefaults'),
    mode: z.literal('edit'),
    expectedRevision: VoiceRevisionSchema,
    values: draftValues,
  }),
]);

const settingsEnvelope = {
  v: z.literal(VOICE_PROTOCOL_VERSION),
  dialogId: z.uuid(),
  messageId: z.uuid(),
};

function settingsMessage<Type extends string, Payload extends z.ZodType>(type: Type, payload: Payload) {
  return z.strictObject({ ...settingsEnvelope, type: z.literal(type), payload });
}

export const VoiceSettingsFrameMessageSchema = boundedVoicePluginJson(
  z.discriminatedUnion('type', [
    settingsMessage('ready', z.strictObject({ supportedVersions: z.array(VoiceGenerationSchema).min(1).max(16) })),
    settingsMessage('options', z.strictObject({ field: VoiceIdSchema, dependencies: pluginConfig })),
    settingsMessage(
      'candidate',
      z.strictObject({ config: VoicePluginConfigCandidateSchema, secretChanges: VoicePluginSecretChangesSchema }),
    ),
  ]),
).meta({ id: 'VoiceSettingsFrameMessage' });
export type VoiceSettingsFrameMessage = z.infer<typeof VoiceSettingsFrameMessageSchema>;

export const VoiceSettingsHostMessageSchema = boundedVoicePluginJson(
  z.discriminatedUnion('type', [
    settingsMessage('init', init),
    settingsMessage('collect', z.strictObject({})),
    settingsMessage(
      'optionsResult',
      z.strictObject({
        requestMessageId: settingsEnvelope.messageId,
        options: z.array(z.strictObject({ value: VoiceIdSchema, label: voiceTextSchema(4096) })),
      }),
    ),
    settingsMessage(
      'optionsFailed',
      z.strictObject({
        requestMessageId: settingsEnvelope.messageId,
        code: VoiceErrorCodeSchema,
        message: voiceTextSchema(VOICE_CONTROL_MAX_BYTES),
      }),
    ),
    settingsMessage(
      'saved',
      z.strictObject({
        revision: VoiceRevisionSchema,
        canonicalValues: VoicePluginConfigValuesSchema,
        secretStatus: VoicePluginSecretStatusSchema,
      }),
    ),
    settingsMessage('validationFailed', z.strictObject({ fieldErrors: z.array(VoiceFieldErrorSchema).min(1) })),
    settingsMessage(
      'saveFailed',
      z.strictObject({ code: VoiceErrorCodeSchema, message: voiceTextSchema(VOICE_CONTROL_MAX_BYTES) }),
    ),
  ]),
).meta({ id: 'VoiceSettingsHostMessage' });
export type VoiceSettingsHostMessage = z.infer<typeof VoiceSettingsHostMessageSchema>;
