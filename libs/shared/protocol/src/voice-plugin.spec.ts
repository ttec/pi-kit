import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { containsSecret, redactSecrets, SECRET_PLACEHOLDER } from './secret-mark';
import {
  hasSameVoicePluginConfigBinding,
  VoicePluginConfigCandidateSchema,
  VoicePluginConfigSnapshotSchema,
  VoicePluginConfigValuesSchema,
  VoicePluginPolicyInputSchema,
  VoicePluginPolicySchema,
  VoicePluginSecretChangesSchema,
  VoicePluginSecretStatusSchema,
  VoiceSettingsFrameMessageSchema,
  VoiceSettingsHostMessageSchema,
} from './voice-plugin';

const dialogId = '11111111-1111-4111-8111-111111111111';
const messageId = '22222222-2222-4222-8222-222222222222';
const envelope = { v: 1, dialogId, messageId };
const values = {
  profileId: 'example-profile',
  fixedConfig: { pipeline: { model: 'example-model', channels: ['a', 'b'] }, credentialSlot: 'speech' },
  mutableConfig: { language: 'de', voice: 'example-voice' },
};
const snapshot = {
  ...values,
  pluginId: 'example-plugin',
  configSchemaVersion: 1,
  configRevision: 1,
  provenance: { pluginVersion: '1.0.0' },
};
const init = {
  pluginId: snapshot.pluginId,
  uiLanguage: 'en',
  configSchemaVersion: 1,
  immutablePaths: ['/fixedConfig'],
  secretStatus: { speech: 'present' },
  capabilities: ['options'],
};

describe('voice plugin configuration', () => {
  it('separates a sparse candidate from a canonical snapshot that never reapplies defaults', () => {
    const candidate = { profileId: values.profileId, mutableConfig: { voice: 'example-voice' } };
    expect(VoicePluginConfigCandidateSchema.parse(candidate)).toEqual(candidate);
    expect(VoicePluginConfigValuesSchema.safeParse(candidate).success).toBe(false);
    expect(VoicePluginConfigSnapshotSchema.parse(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    expect(VoicePluginConfigSnapshotSchema.safeParse({ ...snapshot, configSchemaVersion: 0 }).success).toBe(false);
  });

  it('binds the entire fixed config and version independently of mutable options and property order', () => {
    expect(
      hasSameVoicePluginConfigBinding(snapshot, {
        ...snapshot,
        fixedConfig: { credentialSlot: 'speech', pipeline: { channels: ['a', 'b'], model: 'example-model' } },
        mutableConfig: {},
      }),
    ).toBe(true);
    expect(hasSameVoicePluginConfigBinding(snapshot, { ...snapshot, fixedConfig: {} })).toBe(false);
    expect(
      hasSameVoicePluginConfigBinding(snapshot, {
        ...snapshot,
        fixedConfig: { ...values.fixedConfig, pipeline: { model: 'example-model', channels: ['b', 'a'] } },
      }),
    ).toBe(false);
    expect(hasSameVoicePluginConfigBinding(snapshot, { ...snapshot, configSchemaVersion: 2 })).toBe(false);
    expect(hasSameVoicePluginConfigBinding(snapshot, { ...snapshot, pluginId: 'other-plugin' })).toBe(false);
    expect(hasSameVoicePluginConfigBinding(snapshot, { ...snapshot, profileId: 'other-profile' })).toBe(false);
  });

  it('rejects cyclic, deeply nested and oversized JSON before recursive parsing', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    let deep: unknown = 'leaf';
    for (let i = 0; i < 10_000; i++) deep = { child: deep };
    for (const invalid of [cyclic, deep, { text: '😀'.repeat(32_768) }]) {
      const config = { ...values, fixedConfig: { nested: invalid } };
      expect(VoicePluginConfigCandidateSchema.safeParse(config).success).toBe(false);
      expect(VoicePluginConfigValuesSchema.safeParse(config).success).toBe(false);
      expect(VoicePluginConfigSnapshotSchema.safeParse({ ...snapshot, ...config }).success).toBe(false);
      expect(
        VoiceSettingsFrameMessageSchema.safeParse({
          ...envelope,
          type: 'candidate',
          payload: { config, secretChanges: {} },
        }).success,
      ).toBe(false);
      expect(
        VoiceSettingsHostMessageSchema.safeParse({
          ...envelope,
          type: 'saved',
          payload: { revision: 2, canonicalValues: config, secretStatus: {} },
        }).success,
      ).toBe(false);
    }
  });

  it('rejects own __proto__ keys before parsing can discard them', () => {
    const poisoned: unknown = JSON.parse('{"__proto__":{"action":"keep"}}');
    for (const fixedConfig of [poisoned, { nested: [poisoned] }]) {
      expect(VoicePluginConfigValuesSchema.safeParse({ ...values, fixedConfig }).success).toBe(false);
    }
    expect(VoicePluginSecretChangesSchema.safeParse(poisoned).success).toBe(false);
    expect(VoicePluginSecretStatusSchema.safeParse(poisoned).success).toBe(false);
  });

  it('normalizes only host policy inputs and rejects unrelated audio controls', () => {
    expect(VoicePluginPolicyInputSchema.parse({})).toEqual({ inactivitySeconds: 120, countdownSeconds: 30 });
    expect(VoicePluginPolicyInputSchema.parse({ inactivitySeconds: 3600 })).toEqual({
      inactivitySeconds: 3600,
      countdownSeconds: 30,
    });
    expect(VoicePluginPolicySchema.safeParse({}).success).toBe(false);
    for (const invalid of [
      { inactivitySeconds: 29 },
      { inactivitySeconds: 3601 },
      { countdownSeconds: 4 },
      { countdownSeconds: 121 },
      { deviceFailureSeconds: 10 },
      { sampleRate: 24_000 },
    ]) {
      expect(VoicePluginPolicyInputSchema.safeParse(invalid).success).toBe(false);
    }
    expect(VoicePluginPolicyInputSchema.meta()?.id).not.toBe(VoicePluginPolicySchema.meta()?.id);
  });
});

describe('isolated settings messages', () => {
  it('separates create from edit and requires a canonical config when editing a saved chat', () => {
    const create = { ...init, scope: 'voiceChat', mode: 'create', values: {} };
    const edit = { ...init, scope: 'voiceChat', mode: 'edit', values, expectedRevision: 1 };
    expect(VoiceSettingsHostMessageSchema.parse({ ...envelope, type: 'init', payload: create }).payload).toEqual(
      create,
    );
    expect(VoiceSettingsHostMessageSchema.parse({ ...envelope, type: 'init', payload: edit }).payload).toEqual(edit);
    for (const invalid of [
      { ...create, scope: 'pluginDefaults' },
      { ...create, expectedRevision: 1 },
      { ...edit, expectedRevision: undefined },
      { ...edit, values: { profileId: values.profileId } },
      { ...edit, uiLanguage: 'fr' },
    ]) {
      expect(VoiceSettingsHostMessageSchema.safeParse({ ...envelope, type: 'init', payload: invalid }).success).toBe(
        false,
      );
    }
  });

  it('only accepts declared secret actions from the frame and marks replacement values as write-only secrets', () => {
    const candidate = {
      ...envelope,
      type: 'candidate',
      payload: {
        config: { profileId: values.profileId },
        secretChanges: { speech: { action: 'replace', value: 'fixture-replacement' } },
      },
    };
    expect(VoiceSettingsFrameMessageSchema.parse(candidate)).toEqual(candidate);
    expect(containsSecret(VoiceSettingsFrameMessageSchema)).toBe(true);
    expect(redactSecrets(VoiceSettingsFrameMessageSchema, candidate)).toEqual(SECRET_PLACEHOLDER);
    const saved = {
      ...envelope,
      type: 'saved',
      payload: { revision: 2, canonicalValues: values, secretStatus: { speech: 'present' } },
    };
    expect(VoiceSettingsHostMessageSchema.parse(saved)).toEqual(saved);
    expect(VoiceSettingsHostMessageSchema.safeParse(candidate).success).toBe(false);
    expect(VoiceSettingsFrameMessageSchema.safeParse(saved).success).toBe(false);
    expect(
      VoiceSettingsHostMessageSchema.safeParse({
        ...saved,
        payload: { ...saved.payload, secretStatus: { speech: { value: 'fixture-replacement' } } },
      }).success,
    ).toBe(false);
    const output = z.toJSONSchema(VoiceSettingsFrameMessageSchema);
    expect(JSON.stringify(output)).toContain('"writeOnly":true');
  });
});
