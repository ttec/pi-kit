import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modularCandidateSchema, modularConfigSchema, normalizeModularConfig } from './config';

test('normalizes a sparse candidate once with fixed provider and model identities', () => {
  const values = normalizeModularConfig({ profileId: 'modular' });
  assert.deepEqual(values, {
    profileId: 'modular',
    fixedConfig: {
      stt: { service: 'openai', model: 'gpt-transcribe', credentialSlot: 'openai' },
      llm: { service: 'openai', model: 'gpt-6-luna', credentialSlot: 'openai' },
      tts: { service: 'openai', model: 'gpt-4o-mini-tts', credentialSlot: 'openai' },
    },
    mutableConfig: { language: 'en', voice: 'alloy' },
  });
  assert.deepEqual(modularConfigSchema.parse(values), values);
  assert.equal(modularConfigSchema.safeParse({ profileId: 'modular' }).success, false);
});

test('keeps the selected models while filling defaults and accepts only supported voice and language choices', () => {
  const values = normalizeModularConfig({
    profileId: 'modular',
    fixedConfig: { llm: { model: 'gpt-4.1' }, tts: { model: 'tts-1' } },
    mutableConfig: { language: 'de', voice: 'nova' },
  });
  assert.equal(values.fixedConfig.llm.model, 'gpt-4.1');
  assert.equal(values.fixedConfig.tts.model, 'tts-1');
  assert.deepEqual(values.mutableConfig, { language: 'de', voice: 'nova' });
  assert.deepEqual(normalizeModularConfig(values), values);
  assert.equal(
    modularCandidateSchema.safeParse({ profileId: 'modular', mutableConfig: { voice: 'unknown' } }).success,
    false,
  );
});

test('refuses inline keys, arbitrary endpoints, unknown models, and a different credential slot', () => {
  for (const tts of [
    { apiKey: 'fixture-key' },
    { baseUrl: 'https://example.invalid' },
    { model: 'unknown' },
    { credentialSlot: 'another-slot' },
  ]) {
    assert.equal(modularCandidateSchema.safeParse({ profileId: 'modular', fixedConfig: { tts } }).success, false);
  }
});
