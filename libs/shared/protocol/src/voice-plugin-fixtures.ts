const voiceChatRef = {
  instanceId: '11111111-1111-4111-8111-111111111111',
  voiceChatId: '22222222-2222-4222-8222-222222222222',
};
const settingsEnvelope = {
  v: 1,
  dialogId: '33333333-3333-4333-8333-333333333333',
  messageId: '44444444-4444-4444-8444-444444444444',
};
const profile = {
  profileId: 'example-profile',
  configSchemaVersion: 1,
  candidateSchemaId: 'ExampleProfileCandidate',
  canonicalSchemaId: 'ExampleProfileConfig',
};
const manifest = {
  pluginId: 'example-plugin',
  pluginVersion: '1.0.0',
  settingsResourceId: 'example-editor',
  profiles: [profile],
};
const values = {
  profileId: profile.profileId,
  fixedConfig: { speech: { service: 'example-service', model: 'example-model', credentialSlot: 'speech' } },
  mutableConfig: { voice: 'example-voice' },
};
const snapshot = {
  ...values,
  pluginId: manifest.pluginId,
  configSchemaVersion: profile.configSchemaVersion,
  configRevision: 1,
  provenance: { pluginVersion: manifest.pluginVersion, templateId: 'example-template' },
};
const storeIdentity = { voiceChatRef, pluginId: manifest.pluginId, profileId: profile.profileId };
const secretStatus = { speech: 'present', optional: 'missing' };
const secretChanges = {
  speech: { action: 'keep' },
  replacement: { action: 'replace', value: 'fixture-replacement' },
  optional: { action: 'clear' },
};
const candidate = { profileId: profile.profileId };
const saved = { ...settingsEnvelope, type: 'saved', payload: { revision: 2, canonicalValues: values, secretStatus } };
const ready = { ...settingsEnvelope, type: 'ready', payload: { supportedVersions: [1] } };
const policy = { inactivitySeconds: 120, countdownSeconds: 30 };

const protoKey: unknown = JSON.parse('{"__proto__":{"action":"keep"}}');
const newlineKeyValues = { ...values, fixedConfig: { nested: { '__proto__\n': 'ordinary-value' } } };
const tooDeep = Array.from({ length: 65 }).reduce<unknown>((nested) => ({ nested }), null);

export const VOICE_PLUGIN_CONTRACT_FIXTURES = [
  {
    name: 'canonical-config-rejects-own-proto-key',
    schema: 'VoicePluginConfigValues',
    valid: false,
    input: { ...values, fixedConfig: protoKey },
  },
  {
    name: 'canonical-config-allows-newline-suffixed-proto-key',
    schema: 'VoicePluginConfigValues',
    valid: true,
    input: newlineKeyValues,
    expected: newlineKeyValues,
  },
  {
    name: 'canonical-config-rejects-nested-proto-key',
    schema: 'VoicePluginConfigValues',
    valid: false,
    input: { ...values, fixedConfig: { nested: [protoKey] } },
  },
  {
    name: 'canonical-config-bounds-json-depth',
    schema: 'VoicePluginConfigValues',
    valid: false,
    input: { ...values, fixedConfig: { nested: tooDeep } },
  },
  {
    name: 'secret-changes-reject-own-proto-key',
    schema: 'VoicePluginSecretChanges',
    valid: false,
    input: protoKey,
  },
  {
    name: 'registered-settings-resource',
    schema: 'VoicePluginManifest',
    valid: true,
    input: manifest,
    expected: manifest,
  },
  {
    name: 'no-arbitrary-settings-resource-url',
    schema: 'VoicePluginManifest',
    valid: false,
    input: { ...manifest, settingsResourceId: 'https://example.invalid/editor' },
  },
  {
    name: 'no-duplicate-profile-version',
    schema: 'VoicePluginManifest',
    valid: false,
    input: { ...manifest, profiles: [profile, profile] },
  },
  {
    name: 'different-candidate-and-canonical-schema-ids',
    schema: 'VoicePluginManifest',
    valid: false,
    input: { ...manifest, profiles: [{ ...profile, canonicalSchemaId: profile.candidateSchemaId }] },
  },
  {
    name: 'sparse-profile-candidate',
    schema: 'VoicePluginConfigCandidate',
    valid: true,
    input: candidate,
    expected: candidate,
  },
  { name: 'canonical-values-require-both-parts', schema: 'VoicePluginConfigValues', valid: false, input: candidate },
  {
    name: 'saved-config-snapshot',
    schema: 'VoicePluginConfigSnapshot',
    valid: true,
    input: snapshot,
    expected: snapshot,
  },
  {
    name: 'config-schema-version-is-positive',
    schema: 'VoicePluginConfigSnapshot',
    valid: false,
    input: { ...snapshot, configSchemaVersion: 0 },
  },
  {
    name: 'plugin-store-ownership',
    schema: 'VoicePluginStoreIdentity',
    valid: true,
    input: storeIdentity,
    expected: storeIdentity,
  },
  {
    name: 'store-identity-has-no-file-path',
    schema: 'VoicePluginStoreIdentity',
    valid: false,
    input: { ...storeIdentity, path: '/private/checkpoint' },
  },
  { name: 'host-policy-defaults', schema: 'VoicePluginPolicyInput', valid: true, input: {}, expected: policy },
  { name: 'host-policy-canonical-requires-both-values', schema: 'VoicePluginPolicy', valid: false, input: {} },
  {
    name: 'host-policy-excludes-device-failure',
    schema: 'VoicePluginPolicyInput',
    valid: false,
    input: { deviceFailureSeconds: 10 },
  },
  {
    name: 'secret-status-round-trip',
    schema: 'VoicePluginSecretStatus',
    valid: true,
    input: secretStatus,
    expected: secretStatus,
  },
  {
    name: 'secret-changes-round-trip',
    schema: 'VoicePluginSecretChanges',
    valid: true,
    input: secretChanges,
    expected: secretChanges,
  },
  {
    name: 'clear-secret-has-no-replacement-value',
    schema: 'VoicePluginSecretChanges',
    valid: false,
    input: { optional: { action: 'clear', value: 'fixture-replacement' } },
  },
  { name: 'settings-ready', schema: 'VoiceSettingsFrameMessage', valid: true, input: ready, expected: ready },
  { name: 'settings-saved', schema: 'VoiceSettingsHostMessage', valid: true, input: saved, expected: saved },
  { name: 'frame-cannot-send-settings-saved', schema: 'VoiceSettingsFrameMessage', valid: false, input: saved },
  {
    name: 'settings-saved-status-does-not-echo-secrets',
    schema: 'VoiceSettingsHostMessage',
    valid: false,
    input: { ...saved, payload: { ...saved.payload, secretStatus: { speech: { value: 'fixture-replacement' } } } },
  },
] as const;
