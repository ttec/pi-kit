import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { PkIcon, PkTip } from '@pi-kit/design-system';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { sameVoiceRef, VoiceConversationPresentation } from './voice-view-ports';

@Component({
  selector: 'pk-voice-session-buttons',
  imports: [PkIcon, PkTip, TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex shrink-0 items-center gap-0.5' },
  template: `
    @let action =
      (active()
        ? 'chat.voiceConversationView.controls.end'
        : resume()
          ? 'chat.voiceConversationView.controls.resume'
          : 'chat.voiceConversationView.controls.start'
      ) | transloco;
    <button
      type="button"
      class="btn btn-ghost btn-xs btn-square"
      data-testid="voice-session-toggle"
      [class.text-primary]="active()"
      [attr.aria-label]="action"
      [pkTip]="action"
      [attr.aria-disabled]="disabled()"
      [class.opacity-50]="disabled()"
      (click)="toggle()"
    >
      <pk-icon [name]="active() ? 'stop' : 'play'" size="16" />
    </button>
    @if (active()) {
      @let mic =
        (store.micMuted()
          ? 'chat.voiceConversationView.controls.unmuteMic'
          : 'chat.voiceConversationView.controls.muteMic'
        ) | transloco;
      @let playback =
        (store.playbackMuted()
          ? 'chat.voiceConversationView.controls.unmutePlayback'
          : 'chat.voiceConversationView.controls.mutePlayback'
        ) | transloco;
      <button
        type="button"
        class="btn btn-ghost btn-xs btn-square"
        [class.btn-active]="store.micMuted()"
        [attr.aria-pressed]="store.micMuted()"
        [attr.aria-label]="mic"
        [pkTip]="mic"
        (click)="store.setMicMuted(!store.micMuted())"
      >
        <pk-icon [name]="store.micMuted() ? 'mic-off' : 'mic'" size="16" />
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-xs btn-square"
        [class.btn-active]="store.playbackMuted()"
        [attr.aria-pressed]="store.playbackMuted()"
        [attr.aria-label]="playback"
        [pkTip]="playback"
        (click)="store.setPlaybackMuted(!store.playbackMuted())"
      >
        <pk-icon [name]="store.playbackMuted() ? 'volume-off' : 'volume'" size="16" />
      </button>
    }
  `,
})
export class VoiceSessionButtons {
  readonly ref = input.required<VoiceChatRef>();
  protected readonly store = inject(VoiceConversationStore);
  private readonly presentation = inject(VoiceConversationPresentation);
  protected readonly active = computed(() => sameVoiceRef(this.store.active()?.session.voiceChatRef, this.ref()));
  private readonly details = computed(() => this.presentation.details(this.ref()));
  protected readonly resume = computed(
    () => sameVoiceRef(this.store.lastStartedChat(), this.ref()) || !!this.details()?.hasPriorSession,
  );
  protected readonly disabled = computed(() => {
    const phase = this.store.phase();
    if (this.active()) return phase !== 'connected';
    return (
      (phase !== 'idle' && phase !== 'connected') ||
      this.store.reconcilingStart() ||
      !this.details() ||
      this.details()?.canStart === false
    );
  });

  protected toggle(): void {
    if (this.disabled()) return;
    if (this.active()) void this.store.end();
    else if (this.resume()) void this.store.resume(this.ref());
    else void this.store.start(this.ref());
  }
}
