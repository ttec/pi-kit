import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { PkIcon, PkTip } from '@pi-kit/design-system';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { injectVoiceSessionActions, voiceStatusLabels } from './voice-session-actions';
import { sameVoiceRef } from './voice-view-ports';

@Component({
  selector: 'pk-voice-session-buttons',
  imports: [PkIcon, PkTip, TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-flex shrink-0 items-center gap-0.5' },
  template: `
    @let status = actions.status();
    @let label = statusLabels[status] | transloco;
    <span
      class="voice-status me-2"
      data-testid="voice-session-status"
      [attr.data-state]="status"
      [attr.role]="announceStatus() ? 'status' : null"
      [pkTip]="label"
    >
      @if (status === 'muted') {
        <pk-icon name="mic-off" size="13" aria-hidden="true" />
      } @else {
        <span class="voice-status-light" aria-hidden="true"></span>
      }
      <span class="sr-only">{{ label }}</span>
    </span>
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
  styles: `
    .voice-status {
      display: inline-grid;
      width: 1rem;
      min-height: 1rem;
      place-items: center;
      color: color-mix(in oklab, var(--color-base-content) 68%, var(--color-base-100));
    }
    .voice-status-light {
      width: 0.5rem;
      height: 0.5rem;
      border-radius: 50%;
      background: currentColor;
    }
    .voice-status[data-state='connecting'],
    .voice-status[data-state='connected'],
    .voice-status[data-state='reconnecting'],
    .voice-status[data-state='takeover'],
    .voice-status[data-state='ending'] {
      color: var(--color-warning);
    }
    .voice-status[data-state='ready'] {
      color: var(--color-success);
    }
    .voice-status[data-state='disconnected'] {
      color: var(--color-error);
    }
  `,
})
export class VoiceSessionButtons {
  readonly ref = input.required<VoiceChatRef>();
  readonly global = input(false);
  protected readonly store = inject(VoiceConversationStore);
  protected readonly actions = injectVoiceSessionActions(this.ref);
  protected readonly statusLabels = voiceStatusLabels;
  protected readonly announceStatus = computed(
    () => !this.global() || !sameVoiceRef(this.store.savedView()?.ref, this.ref()),
  );
  protected readonly active = this.actions.active;
  protected readonly resume = this.actions.resume;
  protected readonly disabled = computed(() =>
    this.active() ? this.store.phase() !== 'connected' : !this.actions.canStart(),
  );

  protected toggle(): void {
    if (this.disabled()) return;
    if (this.active()) void this.store.end();
    else void this.actions.start();
  }
}
