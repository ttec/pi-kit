// @vitest-environment jsdom
import type { VoiceSettingsHostMessage } from '@pi-kit/protocol';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
// eslint-disable-next-line @nx/enforce-module-boundaries -- Exercise the same statically bundled plugin editor.
import { liveProfileValidator, normalizeLiveConfig } from '../../../../plugins/pipecat/live/config';
// eslint-disable-next-line @nx/enforce-module-boundaries -- Exercise the same statically bundled plugin editor.
import { modularProfileValidator, normalizeModularConfig } from '../../../../plugins/pipecat/modular/config';

const send = vi.fn();
let receive: (message: VoiceSettingsHostMessage) => void;
const dialogId = '6d36de21-24cb-4ac4-bc94-08f6a893a9bb';
const modular = normalizeModularConfig({ profileId: 'modular' });
const live = normalizeLiveConfig({ profileId: 'gpt-live' });
const profiles = [modular, live];

beforeAll(async () => {
  document.body.innerHTML = '<main id="settings"></main>';
  Object.defineProperty(window, 'voiceSettingsEditor', {
    value: { send, onMessage: (callback: typeof receive) => (receive = callback) },
  });
  // eslint-disable-next-line @nx/enforce-module-boundaries -- This module installs the real editor on the frame.
  await import('../../../../plugins/pipecat/modular/editor');
});

beforeEach(() => send.mockClear());

it.each(profiles)('keeps the credential and canonical fixed values when editing $profileId', (values) => {
  receive({
    v: 1,
    type: 'init',
    dialogId,
    messageId: crypto.randomUUID(),
    payload: {
      pluginId: 'pipecat',
      uiLanguage: 'en',
      configSchemaVersion: 1,
      immutablePaths: ['/fixedConfig', '/profileId'],
      secretStatus: { openai: 'present' },
      capabilities: ['secretChanges'],
      scope: 'voiceChat',
      mode: 'edit',
      expectedRevision: 1,
      values,
    },
  });
  receive({ v: 1, type: 'collect', dialogId, messageId: crypto.randomUUID(), payload: {} });
  expect(send).toHaveBeenCalledExactlyOnceWith({
    type: 'candidate',
    payload: { config: values, secretChanges: { openai: { action: 'keep' } } },
  });
});

it('sends a complete credential action for the first save without a key', () => {
  receive({
    v: 1,
    type: 'init',
    dialogId,
    messageId: crypto.randomUUID(),
    payload: {
      pluginId: 'pipecat',
      uiLanguage: 'en',
      configSchemaVersion: 1,
      immutablePaths: [],
      secretStatus: { openai: 'missing' },
      capabilities: ['secretChanges'],
      scope: 'voiceChat',
      mode: 'create',
      values: { profileId: 'modular' },
    },
  });
  receive({ v: 1, type: 'collect', dialogId, messageId: crypto.randomUUID(), payload: {} });
  expect(send).toHaveBeenCalledExactlyOnceWith({
    type: 'candidate',
    payload: {
      config: expect.objectContaining({ profileId: 'modular' }),
      secretChanges: { openai: { action: 'keep' } },
    },
  });
});

it('offers all three German voices in a saved GPT-Live chat', () => {
  receive({
    v: 1,
    type: 'init',
    dialogId,
    messageId: crypto.randomUUID(),
    payload: {
      pluginId: 'pipecat',
      uiLanguage: 'en',
      configSchemaVersion: 1,
      immutablePaths: ['/fixedConfig', '/profileId'],
      secretStatus: { openai: 'present' },
      capabilities: ['secretChanges'],
      scope: 'voiceChat',
      mode: 'edit',
      expectedRevision: 1,
      values: live,
    },
  });
  const [backend, language, voice] = document.querySelectorAll('select');
  expect(backend.disabled).toBe(true);
  expect(language.value).toBe('en');
  expect(voice.value).toBe('marin');
  language.value = 'de';
  language.dispatchEvent(new Event('change'));
  expect(Array.from(language.options, (option) => option.value)).toEqual(['en', 'de', 'pt', 'fr', 'hi', 'ja', 'ko']);
  expect(Array.from(voice.options, (option) => option.value)).toEqual(['nuri', 'juni', 'flitz']);
  voice.value = 'flitz';
  receive({ v: 1, type: 'collect', dialogId, messageId: crypto.randomUUID(), payload: {} });
  expect(send).toHaveBeenCalledExactlyOnceWith({
    type: 'candidate',
    payload: {
      config: { ...live, mutableConfig: { language: 'de', voice: 'flitz' } },
      secretChanges: { openai: { action: 'keep' } },
    },
  });
});

it('projects only validated models and explicit reasoning settings for display', () => {
  expect(modularProfileValidator.modelMetadata(modular.fixedConfig)).toEqual({
    model: 'gpt-6-luna',
    reasoningEffort: 'none',
  });
  expect(liveProfileValidator.modelMetadata(live.fixedConfig)).toEqual({
    voiceModel: 'gpt-live-1',
    model: 'gpt-6-luna',
    reasoningEffort: 'none',
  });
  const liveWithAnotherModel = normalizeLiveConfig({ profileId: 'gpt-live', fixedConfig: { backendModel: 'gpt-4.1' } });
  expect(liveProfileValidator.modelMetadata(liveWithAnotherModel.fixedConfig)).toEqual({
    voiceModel: 'gpt-live-1',
    model: 'gpt-4.1',
  });
  expect(
    liveProfileValidator.modelMetadata({ ...liveWithAnotherModel.fixedConfig, apiKey: 'synthetic-secret' }),
  ).toBeUndefined();
});
