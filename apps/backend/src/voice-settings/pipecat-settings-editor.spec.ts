// @vitest-environment jsdom
import type { VoiceSettingsHostMessage } from '@pi-kit/protocol';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
// eslint-disable-next-line @nx/enforce-module-boundaries -- Exercise the same statically bundled plugin editor.
import { normalizeLiveConfig } from '../../../../plugins/pipecat/live/config';
// eslint-disable-next-line @nx/enforce-module-boundaries -- Exercise the same statically bundled plugin editor.
import { normalizeModularConfig } from '../../../../plugins/pipecat/modular/config';

const send = vi.fn();
let receive: (message: VoiceSettingsHostMessage) => void;
const dialogId = '6d36de21-24cb-4ac4-bc94-08f6a893a9bb';
const profiles = [normalizeModularConfig({ profileId: 'modular' }), normalizeLiveConfig({ profileId: 'gpt-live' })];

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
