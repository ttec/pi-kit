import { TestBed } from '@angular/core/testing';
import { BackendService } from '@pi-kit/api';
import { TranslocoService } from '@pi-kit/i18n';
import { VoiceSettingsDialogStore, type VoiceSettingsSource } from '@pi-kit/settings/data';
import { VoicePluginDialog } from './voice-plugin-dialog';

const source = (scope: 'create' | 'edit' | 'defaults'): VoiceSettingsSource => ({
  resourceId: 'fixture',
  init: {
    pluginId: 'fixture',
    uiLanguage: 'en',
    configSchemaVersion: 1,
    immutablePaths: [],
    secretStatus: { key: 'present' },
    capabilities: ['options', 'secretChanges'],
    ...(scope === 'create'
      ? { scope: 'voiceChat', mode: 'create', values: {} }
      : scope === 'edit'
        ? {
            scope: 'voiceChat',
            mode: 'edit',
            expectedRevision: 1,
            values: { profileId: 'p', fixedConfig: {}, mutableConfig: {} },
          }
        : { scope: 'pluginDefaults', mode: 'edit', expectedRevision: 1, values: {} }),
  },
  save: vi.fn(),
  options: vi.fn(),
});

describe('VoicePluginDialog', () => {
  afterEach(() => {
    delete window.piKit;
  });
  const open = async (mode: 'create' | 'edit' | 'defaults') => {
    TestBed.configureTestingModule({
      providers: [{ provide: BackendService, useValue: { url: async () => 'http://127.0.0.1:9911' } }],
    });
    const fixture = TestBed.createComponent(VoicePluginDialog);
    fixture.componentRef.setInput('source', source(mode));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  };

  it.each(['create', 'edit', 'defaults'] as const)('uses the isolated desktop-only host for %s', async (mode) => {
    window.piKit = { getBackendUrl: async () => '', confirmVoiceSettingsFrame: async () => true };
    const f = await open(mode);
    const frame = f.nativeElement.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('allow')).toContain("microphone 'none'");
    expect(frame.hidden).toBe(true);
    const dialogId = f.debugElement.injector.get(VoiceSettingsDialogStore).dialogId();
    expect(frame.src).toBe(`http://127.0.0.1:9911/api/voice-settings/fixture/frame.html#${dialogId}`);
    expect(frame.name).toBe('');
    const closed = vi.fn();
    f.componentInstance.closed.subscribe(closed);
    const dialog = f.nativeElement.querySelector('[role=dialog]') as HTMLElement;
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(closed).toHaveBeenCalledOnce();
    expect(f.debugElement.injector.get(VoiceSettingsDialogStore).phase()).toBe('closed');
  });

  it('shows an associated error and never loads a frame without desktop confinement', async () => {
    const f = await open('create');
    const frame = f.nativeElement.querySelector('iframe') as HTMLIFrameElement;
    expect(frame.getAttribute('src')).toBeNull();
    expect(frame.getAttribute('aria-describedby')).toBe('voice-editor-error');
    expect(f.nativeElement.querySelector('[role=alert]')?.textContent).toContain('desktop app');
    expect(f.nativeElement.querySelector('button.btn-primary').disabled).toBe(true);
  });

  it('localizes the dialog and maintains keyboard focus inside the modal', async () => {
    const f = await open('defaults');
    TestBed.inject(TranslocoService).setActiveLang('de');
    f.detectChanges();
    await f.whenStable();
    f.detectChanges();
    expect(f.nativeElement.querySelector('h2').textContent).toBe('Einstellungen des Sprach-Plugins');
    expect(f.nativeElement.querySelector('button.btn-primary').textContent).toContain('Speichern');
    expect(f.nativeElement.querySelector('[role=dialog]').contains(document.activeElement)).toBe(true);
  });

  it('shows save progress and the canonical save result, without rendering replacement credentials', async () => {
    const f = await open('create');
    const store = f.debugElement.injector.get(VoiceSettingsDialogStore);
    const src = source('create');
    let finish!: (value: Awaited<ReturnType<VoiceSettingsSource['save']>>) => void;
    src.save = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const receive = store.start(src, 'en', () => undefined);
    const send = (type: string, payload: unknown) =>
      receive({ v: 1, dialogId: store.dialogId(), messageId: crypto.randomUUID(), type, payload });
    await send('ready', { supportedVersions: [1] });
    f.detectChanges();
    const button = f.nativeElement.querySelector('button.btn-primary') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    button.click();
    const pending = send('candidate', {
      config: { profileId: 'p' },
      secretChanges: { key: { action: 'replace', value: 'replacement-test-value' } },
    });
    f.detectChanges();
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain('Saving');
    const saved = vi.fn();
    f.componentInstance.saved.subscribe(saved);
    finish({
      type: 'saved',
      payload: {
        revision: 1,
        canonicalValues: { profileId: 'p', fixedConfig: {}, mutableConfig: {} },
        secretStatus: { key: 'present' },
      },
    });
    await pending;
    f.detectChanges();
    expect(f.nativeElement.textContent).toContain('Settings saved.');
    expect(f.nativeElement.textContent).not.toContain('replacement-test-value');
    expect(saved).toHaveBeenCalledOnce();
  });
});
