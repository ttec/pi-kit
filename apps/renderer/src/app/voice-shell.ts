import { DestroyRef, Injectable, computed, effect, inject, untracked } from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { VoiceConversationPresentation, type VoiceWorkRef } from '@pi-kit/chat/feature-voice';
import { UiStore } from '@pi-kit/data-access';
import { Language } from '@pi-kit/i18n';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { VoiceSettingsSources } from '@pi-kit/settings/api';
import { VoiceSidebarCatalog } from '@pi-kit/threads/api';
import { WorkViewNavigation } from '@pi-kit/threads/feature-sidebar';
import { ShellStore } from './shell.store';
import { VoiceShellCatalog } from './voice-shell-catalog';

@Injectable()
export class VoiceShell extends VoiceSidebarCatalog implements VoiceConversationPresentation {
  private readonly store = inject(VoiceConversationStore);
  private readonly catalog = inject(VoiceShellCatalog);
  private readonly settings = inject(VoiceSettingsSources);
  private readonly language = inject(Language);
  private readonly navigation = inject(WorkViewNavigation);
  private readonly shell = inject(ShellStore);
  private readonly ui = inject(UiStore);

  override readonly selectedVoiceChat = computed(() => this.store.savedView()?.ref);
  override readonly entries = computed(() => {
    const active = this.store.active()?.session.voiceChatRef;
    const phase = this.store.phase();
    return this.catalog.chats().map((row) => ({
      voiceChatRef: row.voiceChatRef,
      projectRef: row.projectRef,
      title: row.title,
      profileLabel: this.catalog.profileLabel(row),
      status:
        row.voiceChatRef.instanceId === active?.instanceId &&
        row.voiceChatRef.voiceChatId === active.voiceChatId &&
        (phase === 'starting' || phase === 'connected' || phase === 'ending')
          ? phase
          : row.status,
      available: true,
    }));
  });

  constructor() {
    super();
    const refresh = () => void this.catalog.refresh();
    window.addEventListener('focus', refresh);
    inject(DestroyRef).onDestroy(() => window.removeEventListener('focus', refresh));
    effect(() => {
      if (this.store.phase() === 'idle') untracked(refresh);
    });
  }

  override openVoiceChat(ref: VoiceChatRef): void {
    this.ui.closePanel();
    void this.store.openVoiceChat(ref);
  }

  details(ref: VoiceChatRef) {
    return this.catalog.details(ref);
  }

  closeVoiceView(): void {
    if (this.selectedVoiceChat()) this.ui.closePanel();
    this.store.closeVoiceView();
  }

  refresh(): void {
    void this.catalog.refresh();
  }

  openWorkChat(threadId: string): void {
    this.closeVoiceView();
    this.shell.openThread(threadId);
  }

  async openWork(ref: VoiceWorkRef): Promise<void> {
    const phase = this.store.phase();
    await this.navigation.open(
      { instanceId: ref.instanceId, threadId: ref.threadId },
      phase !== 'idle' || this.store.reconcilingStart(),
      (threadId) => this.openWorkChat(threadId),
    );
  }

  readonly openSettings = (voiceChatRef: VoiceChatRef) =>
    this.settings.open({ kind: 'edit', voiceChatRef, uiLanguage: this.language.code() });
}
