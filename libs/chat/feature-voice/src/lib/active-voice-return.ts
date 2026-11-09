import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { SessionRef, VoiceChatRef } from '@pi-kit/protocol';
import { VoiceSessionControls } from './voice-session-controls';
import { VoiceConversationPresentation } from './voice-view-ports';

/** Mount in a work view. The shell owns navigation to the emitted saved conversation ref. */
@Component({
  selector: 'pk-active-voice-return',
  imports: [TranslocoPipe, VoiceSessionControls],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:focusin)': 'rememberStripFocus($event)' },
  template: `
    @if (active(); as ref) {
      <section
        #strip
        class="voice-return rounded-box border border-base-300 bg-base-100 p-2"
        [attr.aria-label]="'chat.voiceConversationView.return.label' | transloco"
        data-testid="active-voice-return"
      >
        <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="text-xs opacity-80">{{ 'chat.voiceConversationView.return.label' | transloco }}</p>
            <p class="text-sm font-semibold wrap-anywhere">
              {{ title() || ('chat.voiceConversationView.view.fallback' | transloco) }}
            </p>
          </div>
          <div class="flex flex-wrap gap-1">
            <button
              #back
              type="button"
              class="btn btn-sm btn-primary"
              data-testid="voice-return"
              (click)="openVoice.emit(ref)"
            >
              {{ 'chat.voiceConversationView.return.go' | transloco }}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              data-testid="voice-return-end"
              [disabled]="store.phase() === 'ending'"
              (click)="end()"
            >
              {{ 'chat.voiceConversationView.return.end' | transloco }}
            </button>
          </div>
        </div>
        @if (store.phase() === 'ending') {
          <p class="mt-1 text-sm" role="status">{{ 'chat.voiceConversationView.view.ending' | transloco }}</p>
        }
      </section>
    }
    <pk-voice-session-controls
      [showActivePrompts]="!!active() && store.phase() === 'connected'"
      [showIssues]="!!active() || showEndResult()"
      [focusScope]="workFocusFallback()"
      (restoreFocus)="restorePromptFocus()"
      (endRequested)="end()"
    />
    <div class="sr-only" role="status" aria-atomic="true">
      @if (ended()) {
        {{ 'chat.voiceConversationView.return.ended' | transloco }}
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
  `,
})
export class ActiveVoiceReturn {
  /** A focusable heading or other stable anchor in the current work view, outside this strip. */
  readonly workFocusFallback = input.required<HTMLElement>();
  readonly openVoice = output<VoiceChatRef>();
  protected readonly store = inject(VoiceConversationStore);
  private readonly presentation = inject(VoiceConversationPresentation, { optional: true });
  protected readonly active = computed(() => this.store.active()?.session.voiceChatRef);
  protected readonly title = computed(() => {
    const ref = this.active();
    return ref ? this.presentation?.details(ref)?.title : undefined;
  });
  protected readonly showEndResult = signal(false);
  protected readonly ended = signal(false);
  private readonly backButton = viewChild<ElementRef<HTMLButtonElement>>('back');
  private readonly strip = viewChild<ElementRef<HTMLElement>>('strip');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private focusedStrip: { element: HTMLElement; fallback: HTMLElement; session: SessionRef } | undefined;

  constructor() {
    afterRenderEffect(() => {
      const element = this.strip()?.nativeElement;
      const fallback = this.workFocusFallback();
      const session = this.store.active()?.session;
      const previous = this.focusedStrip;
      if (!previous || (previous.element === element && previous.fallback === fallback && previous.session === session))
        return;
      this.focusedStrip = undefined;
      if (!element && !session && previous.fallback === fallback) untracked(() => this.focusIfLost(fallback));
    });
  }

  protected rememberStripFocus(event: FocusEvent): void {
    const target = event.target;
    if (!(target instanceof Node) || target === this.host.nativeElement.ownerDocument.body) return;
    const element = this.strip()?.nativeElement;
    const session = this.store.active()?.session;
    this.focusedStrip =
      element?.contains(target) && session ? { element, session, fallback: this.workFocusFallback() } : undefined;
  }

  protected restorePromptFocus(): void {
    const back = this.store.phase() === 'connected' ? this.backButton()?.nativeElement : undefined;
    this.focusIfLost(back ?? this.workFocusFallback());
  }

  private focusIfLost(target: HTMLElement): void {
    const document = this.host.nativeElement.ownerDocument;
    if (target.isConnected && document.activeElement === document.body) target.focus();
  }

  protected async end(): Promise<void> {
    this.showEndResult.set(true);
    this.ended.set(false);
    this.ended.set(await this.store.end());
  }
}
