import { TestBed } from '@angular/core/testing';
import type { VoiceSettingsFrameMessage, VoiceSettingsHostMessage } from '@pi-kit/protocol';
import { VoiceSettingsDialogStore, type VoiceSettingsSource } from './voice-settings-dialog.store';

const init: Extract<VoiceSettingsHostMessage, { type: 'init' }>['payload'] = {
  pluginId: 'test',
  uiLanguage: 'en',
  configSchemaVersion: 1,
  immutablePaths: [],
  secretStatus: { key: 'present' },
  capabilities: ['options', 'secretChanges'],
  scope: 'voiceChat',
  mode: 'create',
  values: {},
};
describe('VoiceSettingsDialogStore', () => {
  const open = () => {
    TestBed.configureTestingModule({ providers: [VoiceSettingsDialogStore] });
    const store = TestBed.inject(VoiceSettingsDialogStore);
    const messages: VoiceSettingsHostMessage[] = [];
    const source: VoiceSettingsSource = {
      resourceId: 'test',
      init,
      options: vi.fn(async () => [{ value: 'one', label: 'One' }]),
      save: vi.fn(async () => ({
        type: 'saved' as const,
        payload: {
          revision: 1,
          canonicalValues: { profileId: 'p', fixedConfig: {}, mutableConfig: {} },
          secretStatus: { key: 'present' as const },
        },
      })),
    };
    const receive = store.start(source, 'de', (message) => messages.push(message));
    const send = (type: VoiceSettingsFrameMessage['type'], payload: unknown, dialogId = store.dialogId()) =>
      receive({ v: 1, dialogId, messageId: crypto.randomUUID(), type, payload });
    return { store, source, messages, receive, send };
  };

  it('sends locale and statuses only, and saves only a collected candidate', async () => {
    const s = open();
    await s.send('ready', { supportedVersions: [1] });
    expect(s.messages[0]).toMatchObject({
      type: 'init',
      payload: { uiLanguage: 'de', secretStatus: { key: 'present' } },
    });
    const candidate = {
      config: { profileId: 'p' },
      secretChanges: { key: { action: 'replace', value: 'replacement-test-value' } },
    };
    await s.send('candidate', candidate);
    expect(s.source.save).not.toHaveBeenCalled();
    s.store.collect();
    await s.send('candidate', candidate);
    expect(s.source.save).toHaveBeenCalledOnce();
    expect(JSON.stringify(s.messages)).not.toContain('replacement-test-value');
    expect(s.store.phase()).toBe('saved');
  });

  it('rejects wrong dialogs, malformed payloads and stale receivers', async () => {
    const s = open();
    await s.send('ready', { supportedVersions: [1] }, crypto.randomUUID());
    expect(s.messages).toHaveLength(0);
    await s.send('ready', { supportedVersions: [1] });
    s.store.collect();
    await s.send('candidate', {
      config: { profileId: 'p', mutableConfig: { oversized: 'x'.repeat(150_000) } },
      secretChanges: {},
    });
    expect(s.source.save).not.toHaveBeenCalled();
    s.messages.length = 0;
    const old = s.receive;
    s.store.close();
    s.store.start(s.source, 'en', (message) => s.messages.push(message));
    await old({
      v: 1,
      dialogId: s.store.dialogId(),
      messageId: crypto.randomUUID(),
      type: 'ready',
      payload: { supportedVersions: [1] },
    });
    expect(s.messages).toHaveLength(0);
    await s.receive({ deeply: Array(200_000).fill('x') });
    expect(s.source.save).not.toHaveBeenCalled();
  });

  it('drops options and save completions after cancellation and never echoes thrown credentials', async () => {
    const s = open();
    await s.send('ready', { supportedVersions: [1] });
    s.source.save = vi.fn(async () => {
      throw new Error('replacement-test-value');
    });
    s.store.collect();
    await s.send('candidate', {
      config: { profileId: 'p' },
      secretChanges: { key: { action: 'replace', value: 'replacement-test-value' } },
    });
    expect(s.store.phase()).toBe('ready');
    expect(JSON.stringify(s.messages)).not.toContain('replacement-test-value');
    let finish!: (value: { value: string; label: string }[]) => void;
    s.source.options = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = s.send('options', { field: 'model', dependencies: {} });
    s.store.close();
    const count = s.messages.length;
    finish([{ value: 'one', label: 'One' }]);
    await pending;
    expect(s.messages).toHaveLength(count);
    expect(s.store.phase()).toBe('closed');
  });

  it('scrubs a replacement immediately on cancel even if the save has not settled', async () => {
    const s = open();
    await s.send('ready', { supportedVersions: [1] });
    let finish!: (value: Awaited<ReturnType<VoiceSettingsSource['save']>>) => void;
    let captured!: Parameters<VoiceSettingsSource['save']>[0];
    let signal!: AbortSignal;
    s.source.save = (candidate, cancellation) => {
      captured = candidate;
      signal = cancellation;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    s.store.collect();
    const pending = s.send('candidate', {
      config: { profileId: 'p' },
      secretChanges: { key: { action: 'replace', value: 'replacement-test-value' } },
    });
    expect(JSON.stringify(captured)).toContain('replacement-test-value');
    s.store.close();
    expect(signal.aborted).toBe(true);
    expect(JSON.stringify(captured)).not.toContain('replacement-test-value');
    const count = s.messages.length;
    finish({
      type: 'saved',
      payload: {
        revision: 1,
        canonicalValues: { profileId: 'p', fixedConfig: {}, mutableConfig: {} },
        secretStatus: { key: 'present' },
      },
    });
    await pending;
    expect(s.messages).toHaveLength(count);
    expect(s.store.phase()).toBe('closed');
  });
});
