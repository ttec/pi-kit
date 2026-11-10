import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { EnvironmentsStore, ToastStore, UiStore } from '@pi-kit/data-access';
import { Language } from '@pi-kit/i18n';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { VoiceSettingsSources } from '@pi-kit/settings/api';
import { OpenWorkbench } from '@pi-kit/threads/api';
import { ShellStore } from './shell.store';
import { VoiceShell } from './voice-shell';
import { VoiceShellCatalog } from './voice-shell-catalog';

const owner = '11111111-1111-4111-8111-111111111111';
const peer = '22222222-2222-4222-8222-222222222222';
const ref: VoiceChatRef = { instanceId: owner, voiceChatId: '33333333-3333-4333-8333-333333333333' };

describe('desktop voice shell', () => {
  const openVoiceChat = vi.fn();
  const closeVoiceView = vi.fn();
  const openThread = vi.fn();
  const open = vi.fn();
  const navigate = vi.fn();
  const start = vi.fn();
  const closePanel = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    TestBed.configureTestingModule({
      providers: [
        VoiceShell,
        { provide: Language, useValue: { t: (key: string) => key, code: () => 'en' } },
        {
          provide: VoiceConversationStore,
          useValue: {
            active: signal({ session: { voiceChatRef: ref } }),
            phase: signal('connected'),
            savedView: signal({ ref }),
            openVoiceChat,
            closeVoiceView,
            start,
          },
        },
        { provide: VoiceShellCatalog, useValue: { refresh: vi.fn(), chats: signal([]) } },
        { provide: VoiceSettingsSources, useValue: {} },
        { provide: ShellStore, useValue: { openThread } },
        { provide: EnvironmentsStore, useValue: { ownerId: () => owner, context: { remote: false }, navigate } },
        { provide: ToastStore, useValue: { show: vi.fn() } },
        { provide: UiStore, useValue: { closePanel } },
        { provide: OpenWorkbench, useValue: { open } },
      ],
    });
  });

  it('opens saved history without starting audio', () => {
    TestBed.inject(VoiceShell).openVoiceChat(ref);
    expect(openVoiceChat).toHaveBeenCalledWith(ref);
    expect(start).not.toHaveBeenCalled();
  });

  it('shows same-owner work in this view and leaves the active voice session untouched', async () => {
    await TestBed.inject(VoiceShell).openWork({ type: 'work', instanceId: owner, threadId: 'same' });
    expect(closeVoiceView).toHaveBeenCalledOnce();
    expect(openThread).toHaveBeenCalledWith('same');
    expect(open).not.toHaveBeenCalled();
  });

  it('opens remote work in an independent workbench without changing the original selection', async () => {
    await TestBed.inject(VoiceShell).openWork({ type: 'work', instanceId: peer, threadId: 'same' });
    expect(open).toHaveBeenCalledWith({ instanceId: peer, threadId: 'same' });
    expect(navigate).not.toHaveBeenCalled();
    expect(openThread).not.toHaveBeenCalled();
    expect(closeVoiceView).not.toHaveBeenCalled();
  });
});
