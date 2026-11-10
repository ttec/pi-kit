import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveConfigSchema, normalizeLiveConfig } from './config';
import { liveLanguages, liveVoicesByLanguage } from './config-options';

test('uses GPT-Live client delegation and selects the documented German voice', () => {
  assert.deepEqual(normalizeLiveConfig({ profileId: 'gpt-live', mutableConfig: { language: 'de' } }), {
    profileId: 'gpt-live',
    fixedConfig: {
      model: 'gpt-live-1',
      delegation: 'client',
      backendModel: 'gpt-6-luna',
      credentialSlot: 'openai',
    },
    mutableConfig: { language: 'de', voice: 'nuri' },
  });
});

test('rejects substitute models, inline credentials and unsupported voice-language pairs', () => {
  assert.throws(() => normalizeLiveConfig({ profileId: 'gpt-live', fixedConfig: { model: 'gpt-realtime' } }));
  assert.throws(() => normalizeLiveConfig({ profileId: 'gpt-live', fixedConfig: { apiKey: 'fixture' } }));
  const canonical = normalizeLiveConfig({ profileId: 'gpt-live' });
  assert.equal(
    liveConfigSchema.safeParse({ ...canonical, mutableConfig: { language: 'de', voice: 'marin' } }).success,
    false,
  );
  assert.throws(() =>
    normalizeLiveConfig({ profileId: 'gpt-live', mutableConfig: { language: 'de', voice: 'marin' } }),
  );
});

test('accepts each documented voice in its language group', () => {
  for (const language of liveLanguages) {
    for (const voice of liveVoicesByLanguage[language]) {
      const mutableConfig = { language, voice };
      assert.deepEqual(normalizeLiveConfig({ profileId: 'gpt-live', mutableConfig }).mutableConfig, mutableConfig);
    }
  }
});
