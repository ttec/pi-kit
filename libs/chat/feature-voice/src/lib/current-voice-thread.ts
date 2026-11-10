import { ChangeDetectionStrategy, Component, computed, inject, output } from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { PkIcon, PkTip } from '@pi-kit/design-system';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { VoiceSessionButtons } from './voice-session-buttons';
import { sameVoiceRef, VoiceConversationPresentation } from './voice-view-ports';

@Component({
  selector: 'pk-current-voice-thread',
  imports: [PkIcon, PkTip, TranslocoPipe, VoiceSessionButtons],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block shrink-0' },
  template: `
    @if (currentVoice(); as ref) {
      @let audio = store.audioState().phase;
      <section
        class="shrink-0 border-t border-base-300 px-2 py-1"
        aria-labelledby="current-voice-heading"
        data-testid="current-voice-thread"
      >
        <h2 id="current-voice-heading" class="text-xs text-muted">
          {{ 'chat.voiceConversationView.controls.current' | transloco }}
        </h2>
        <div class="flex min-w-0 items-center gap-1">
          @let title = presentation.details(ref)?.title || ('chat.voiceConversationView.view.fallback' | transloco);
          <button
            type="button"
            class="min-w-0 truncate text-left text-sm font-medium hover:underline"
            data-testid="current-voice-open"
            [pkTip]="title"
            (click)="opened.emit(ref)"
          >
            {{ title }}
          </button>
          <pk-voice-session-buttons class="ml-auto" [ref]="ref" />
          @if (store.phase() === 'starting' && sameVoiceRef(store.pendingChat(), ref)) {
            @let cancel = 'chat.voiceConversationView.view.cancel' | transloco;
            <button
              type="button"
              class="btn btn-ghost btn-xs btn-square"
              [attr.aria-label]="cancel"
              [pkTip]="cancel"
              (click)="cancelStart($event)"
            >
              <pk-icon name="close" size="16" />
            </button>
          }
          @if (currentVoiceActive() && audio === 'reconnect-required') {
            @let reconnect = 'chat.voiceConversationView.session.reconnect' | transloco;
            <button
              type="button"
              class="btn btn-ghost btn-xs btn-square text-warning"
              data-testid="voice-reconnect"
              [attr.aria-label]="reconnect"
              [pkTip]="reconnect"
              (click)="reconnectCurrentVoice($event)"
            >
              <pk-icon name="refresh" size="16" />
            </button>
          }
        </div>
        <p class="text-xs text-muted" role="status" aria-atomic="true">
          @if (currentVoiceActive()) {
            @if (store.phase() === 'ending') {
              {{ 'chat.voiceConversationView.view.ending' | transloco }}
            } @else if (audio === 'reconnecting') {
              {{ 'chat.voiceConversationView.controls.reconnecting' | transloco }}
            } @else if (audio === 'reconnect-required') {
              {{ 'chat.voiceConversationView.controls.disconnected' | transloco }}
            } @else if (audio === 'starting' || audio === 'switching') {
              {{ 'chat.voiceConversationView.session.audioConnecting' | transloco }}
            } @else {
              {{ 'chat.voiceConversationView.view.activeHere' | transloco }}
            }
          } @else if (sameVoiceRef(store.pendingChat(), ref)) {
            {{ 'chat.voiceConversationView.view.starting' | transloco }}
          } @else {
            {{ 'chat.voiceConversationView.controls.ended' | transloco }}
          }
        </p>
      </section>
    }
  `,
})
export class CurrentVoiceThread {
  readonly opened = output<VoiceChatRef>();
  protected readonly store = inject(VoiceConversationStore);
  protected readonly presentation = inject(VoiceConversationPresentation);
  protected readonly currentVoice = this.store.lastStartedChat;
  protected readonly sameVoiceRef = sameVoiceRef;
  protected readonly currentVoiceActive = computed(() => {
    const ref = this.currentVoice();
    return !!ref && sameVoiceRef(this.store.active()?.session.voiceChatRef, ref);
  });

  protected reconnectCurrentVoice(event: Event): void {
    this.focusSessionToggle(event);
    void this.store.reconnectAudio();
  }

  protected cancelStart(event: Event): void {
    this.focusSessionToggle(event);
    this.store.cancelStart();
  }

  private focusSessionToggle(event: Event): void {
    const button = event.currentTarget as HTMLElement;
    button.parentElement?.querySelector<HTMLButtonElement>('[data-testid="voice-session-toggle"]')?.focus();
  }
}
