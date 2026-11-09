import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  ViewEncapsulation,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { CopilotChatView } from '@copilotkit/angular';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { VoiceComposer } from './voice-composer';
import { VoiceProfile } from './voice-profile';
import { VoiceSessionControls } from './voice-session-controls';
import { VoiceTranscript } from './voice-transcript';
import {
  sameVoiceRef,
  VoiceConversationPresentation,
  type VoiceOneOffSelection,
  type VoiceSettingsOpener,
} from './voice-view-ports';
import { VoiceWorkActivityPanel } from './voice-work-activity';

@Component({
  selector: 'pk-voice-conversation-view',
  imports: [
    CopilotChatView,
    TranslocoPipe,
    VoiceComposer,
    VoiceProfile,
    VoiceSessionControls,
    VoiceTranscript,
    VoiceWorkActivityPanel,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  templateUrl: './voice-conversation-view.html',
  styleUrl: './voice-conversation-view.css',
})
export class VoiceConversationView {
  /** The shell binds the authorized settings source for this exact saved ref. */
  readonly openSettings = input<VoiceSettingsOpener>();
  readonly settingsSaved = output<VoiceChatRef>();
  readonly returnToVoice = output<VoiceChatRef>();
  readonly oneOffChanged = output<VoiceOneOffSelection>();
  protected readonly store = inject(VoiceConversationStore);
  private readonly presentation = inject(VoiceConversationPresentation, { optional: true });
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly primaryAction = viewChild<ElementRef<HTMLButtonElement>>('primary');
  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('heading');
  protected readonly selection = computed(() => {
    const selected = this.store.savedView();
    return selected ? [selected] : [];
  });
  protected readonly selectedDetails = computed(() => {
    const ref = this.store.savedView()?.ref;
    return ref ? this.presentation?.details(ref) : undefined;
  });
  protected readonly pendingTitle = computed(() => {
    const ref = this.store.pendingChat();
    return ref ? this.presentation?.details(ref)?.title : undefined;
  });
  protected readonly activeRef = computed(() => this.store.active()?.session.voiceChatRef);
  protected readonly activeTitle = computed(() => {
    const ref = this.activeRef();
    return ref ? this.presentation?.details(ref)?.title : undefined;
  });
  protected readonly viewingActive = computed(() => {
    const ref = this.activeRef();
    return !!ref && sameVoiceRef(this.store.savedView()?.ref, ref);
  });
  protected readonly audioLive = computed(
    () =>
      this.store.phase() === 'connected' &&
      this.store.audioState().phase === 'active' &&
      !this.store.audioState().issue,
  );

  protected async start(ref: VoiceChatRef, resume: boolean): Promise<void> {
    const starting = resume ? this.store.resume(ref) : this.store.start(ref);
    this.restoreAfterRender();
    await starting;
    this.restoreAfterRender();
  }

  protected cancel(): void {
    this.store.cancelStart();
    this.restoreAfterRender();
  }

  protected async end(): Promise<void> {
    await this.store.end();
    this.restoreAfterRender();
  }

  protected async reloadHistory(ref: VoiceChatRef): Promise<void> {
    await this.store.openVoiceChat(ref);
    this.restoreAfterRender();
  }

  protected focusPrimary(): void {
    const document = this.host.nativeElement.ownerDocument;
    if (document.activeElement !== document.body || this.store.phase() === 'takeover') return;
    const primary = this.primaryAction()?.nativeElement;
    (primary && !primary.disabled ? primary : this.heading()?.nativeElement)?.focus({ preventScroll: true });
  }

  private restoreAfterRender(): void {
    if (this.destroyRef.destroyed) return;
    afterNextRender(() => this.focusPrimary(), { injector: this.injector });
  }
}
