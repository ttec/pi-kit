import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  ViewEncapsulation,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { CopilotChatView } from '@copilotkit/angular';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { VoiceChatRef, VoiceDebugEntry } from '@pi-kit/protocol';
import { VoiceComposer } from './voice-composer';
import { VoiceSessionControls } from './voice-session-controls';
import { VoiceTranscript } from './voice-transcript';
import { sameVoiceRef, VoiceConversationPresentation, VoiceDebugHistory, VoiceWorkRouting } from './voice-view-ports';

@Component({
  selector: 'pk-voice-conversation-view',
  imports: [CopilotChatView, TranslocoPipe, VoiceComposer, VoiceSessionControls, VoiceTranscript],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  templateUrl: './voice-conversation-view.html',
  styleUrl: './voice-conversation-view.css',
})
export class VoiceConversationView {
  protected readonly store = inject(VoiceConversationStore);
  private readonly presentation = inject(VoiceConversationPresentation, { optional: true });
  private readonly routing = inject(VoiceWorkRouting, { optional: true });
  private readonly debug = inject(VoiceDebugHistory, { optional: true });
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly primaryAction = viewChild<ElementRef<HTMLButtonElement>>('primary');
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly selectedRef = computed(() => this.store.savedView()?.ref);
  private readonly debugSnapshot = signal<{ ref: VoiceChatRef; entries: readonly VoiceDebugEntry[] } | undefined>(
    undefined,
  );
  protected readonly debugEntries = computed(() => {
    const ref = this.selectedRef();
    const snapshot = this.debugSnapshot();
    return ref && sameVoiceRef(snapshot?.ref, ref) ? snapshot?.entries : undefined;
  });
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
  private readonly workActivity = computed(() => {
    const ref = this.store.savedView()?.ref;
    return ref ? this.routing?.activity(ref) : undefined;
  });
  protected readonly target = computed(() => this.workActivity()?.target);
  protected readonly targetTitle = computed(() => {
    const target = this.target();
    return target?.status === 'ready' ? target.chat.title : undefined;
  });
  protected readonly targetStatusKey = computed(() => {
    const access = this.workActivity()?.access;
    const status = access && access !== 'ready' ? access : this.target()?.status;
    return status && status !== 'ready' && status !== 'none'
      ? 'chat.voiceConversationView.routing.' + status
      : undefined;
  });
  protected readonly viewingActive = computed(() => {
    const ref = this.activeRef();
    return !!ref && sameVoiceRef(this.store.savedView()?.ref, ref);
  });

  constructor() {
    const debug = this.debug;
    if (debug)
      effect((cleanup) => {
        const ref = this.selectedRef();
        if (!ref) return;
        this.debugSnapshot.set(undefined);
        let current = true;
        const stop = debug.observe(ref, (entries) => {
          if (current && sameVoiceRef(this.selectedRef(), ref)) this.debugSnapshot.set({ ref, entries });
        });
        cleanup(() => {
          current = false;
          stop();
        });
      });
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
