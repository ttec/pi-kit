import { CdkTrapFocus } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { SessionRef } from '@pi-kit/protocol';

const issueLabels = {
  startFailed: 'chat.voiceConversationView.session.startFailed',
  startTimedOut: 'chat.voiceConversationView.session.startTimedOut',
  cancelled: 'chat.voiceConversationView.session.cancelled',
  takeoverDeclined: 'chat.voiceConversationView.session.takeoverDeclined',
  takeoverExpired: 'chat.voiceConversationView.session.takeoverExpired',
  ownerLost: 'chat.voiceConversationView.session.ownerLost',
  connectionLost: 'chat.voiceConversationView.session.connectionLost',
  endFailed: 'chat.voiceConversationView.session.endFailed',
  endTimedOut: 'chat.voiceConversationView.session.endTimedOut',
  audioFailed: 'chat.voiceConversationView.session.audioFailed',
} as const;

interface PromptFocus {
  element: HTMLElement;
  session: SessionRef;
  scope: HTMLElement | undefined;
  origin: HTMLElement | undefined;
}

@Component({
  selector: 'pk-voice-session-controls',
  imports: [CdkTrapFocus, TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:focusin)': 'rememberPromptFocus($event)',
    '(document:keydown)': 'focusCountdown($event)',
  },
  template: `
    @let prompt = inactivity();
    <div class="sr-only" role="status" aria-atomic="true">
      @if (audioInterrupted()) {
        {{ 'chat.voiceConversationView.session.audioRecovery' | transloco }}
      } @else if (prompt) {
        {{ prompt.question }}
        {{ 'chat.voiceConversationView.session.countdownShortcut' | transloco }}
      } @else if (showActivePrompts() && audioConnecting()) {
        {{ 'chat.voiceConversationView.session.audioConnecting' | transloco }}
      }
    </div>

    @if (showIssues()) {
      <div class="text-sm" role="status" aria-atomic="true">
        @if (store.captureConflictHint(); as conflict) {
          <p class="voice-notice">{{ conflict }}</p>
        } @else if (issueKey(); as issue) {
          <p class="voice-notice">{{ issue | transloco }}</p>
        }
      </div>
    }

    @if (audioInterrupted()) {
      <section
        #activePrompt
        class="voice-notice"
        data-testid="voice-audio-recovery"
        [attr.aria-label]="'chat.voiceConversationView.session.audioRecovery' | transloco"
      >
        <p class="font-semibold">{{ 'chat.voiceConversationView.session.audioRecovery' | transloco }}</p>
        <p class="mt-1 text-sm">{{ 'chat.voiceConversationView.session.audioHelp' | transloco }}</p>
        <div class="mt-2 flex flex-wrap gap-2">
          <button type="button" class="btn btn-sm btn-primary" data-testid="voice-reconnect" (click)="reconnect()">
            {{ 'chat.voiceConversationView.session.reconnect' | transloco }}
          </button>
          <button type="button" class="btn btn-sm" (click)="endRequested.emit()">
            {{ 'chat.voiceConversationView.view.end' | transloco }}
          </button>
        </div>
      </section>
    } @else if (prompt) {
      <section
        #activePrompt
        class="voice-notice voice-countdown rounded-box border border-base-300 shadow-xl"
        data-testid="voice-inactivity"
        [attr.aria-label]="prompt.question"
      >
        <p class="font-semibold">{{ prompt.question }}</p>
        <span class="sr-only" role="timer">{{ prompt.keepOpen }}</span>
        <p class="mt-1 text-sm opacity-80">{{ 'chat.voiceConversationView.session.countdownShortcut' | transloco }}</p>
        <div class="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            class="btn btn-sm btn-primary"
            #continueButton
            data-testid="voice-continue"
            aria-keyshortcuts="Alt+Shift+V"
            [attr.aria-label]="'chat.voiceConversationView.session.continue' | transloco"
            (click)="keepOpen()"
          >
            <span aria-hidden="true">{{ prompt.keepOpen }}</span>
          </button>
          <button type="button" class="btn btn-sm" data-testid="voice-inactivity-end" (click)="endRequested.emit()">
            {{ prompt.endNow }}
          </button>
        </div>
      </section>
    } @else if (showActivePrompts() && audioConnecting()) {
      <p class="voice-notice text-sm">{{ 'chat.voiceConversationView.session.audioConnecting' | transloco }}</p>
    }

    @if (takeover()) {
      <div class="voice-modal-backdrop">
        <section
          #dialog
          class="voice-modal rounded-box border border-base-300 bg-base-100 p-5 shadow-xl"
          role="dialog"
          aria-modal="true"
          aria-labelledby="voice-takeover-heading"
          aria-describedby="voice-takeover-description"
          cdkTrapFocus
          [cdkTrapFocusAutoCapture]="true"
          (keydown.escape)="$event.preventDefault(); $event.stopPropagation(); decline()"
        >
          <h2 id="voice-takeover-heading" class="text-lg font-semibold wrap-anywhere">
            @if (takeoverTitle(); as title) {
              {{ 'chat.voiceConversationView.session.takeoverTitle' | transloco: { title } }}
            } @else {
              {{ 'chat.voiceConversationView.session.takeover' | transloco }}
            }
          </h2>
          <p id="voice-takeover-description" class="mt-2 text-sm">
            {{ 'chat.voiceConversationView.session.takeoverHelp' | transloco }}
          </p>
          <div class="mt-4 flex flex-wrap gap-2">
            <button
              #declineButton
              cdkFocusInitial
              type="button"
              class="btn btn-sm"
              data-testid="voice-decline"
              (click)="decline()"
            >
              {{ 'chat.voiceConversationView.session.decline' | transloco }}
            </button>
            <button type="button" class="btn btn-sm btn-primary" data-testid="voice-confirm" (click)="confirm()">
              {{ 'chat.voiceConversationView.session.confirm' | transloco }}
            </button>
          </div>
        </section>
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
    .voice-notice {
      margin-top: 0.65rem;
      padding: 0.65rem 0.75rem;
      border-inline-start: 3px solid var(--color-warning);
      background: var(--color-base-100);
    }
    .voice-countdown {
      position: fixed;
      z-index: 55;
      inset-inline: max(0.75rem, env(safe-area-inset-left)) max(0.75rem, env(safe-area-inset-right));
      inset-block-end: max(0.75rem, env(safe-area-inset-bottom));
      width: auto;
      max-inline-size: 32rem;
      max-block-size: calc(100dvh - 1.5rem);
      margin: 0 auto;
      overflow: auto;
      border-inline-start: 3px solid var(--color-warning);
    }
    .voice-countdown-top {
      inset-block-start: max(0.75rem, env(safe-area-inset-top));
      inset-block-end: auto;
    }
    .voice-countdown .btn {
      min-height: 2rem;
      height: auto;
      max-width: 100%;
      white-space: normal;
    }
    .voice-modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 100;
      display: grid;
      place-items: center;
      padding: 1rem;
      background: rgb(0 0 0 / 0.44);
    }
    .voice-modal {
      width: min(100%, 28rem);
      max-height: 100%;
      overflow: auto;
    }
  `,
})
export class VoiceSessionControls {
  readonly showTakeover = input(false);
  readonly takeoverTitle = input<string>();
  readonly showActivePrompts = input(false);
  readonly showIssues = input(true);
  readonly focusScope = input<HTMLElement>();
  readonly restoreFocus = output<void>();
  readonly endRequested = output<void>();
  protected readonly store = inject(VoiceConversationStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly dialog = viewChild<ElementRef<HTMLElement>>('dialog');
  private readonly declineButton = viewChild<ElementRef<HTMLButtonElement>>('declineButton');
  private hadDialog = false;
  private readonly activePrompt = viewChild<ElementRef<HTMLElement>>('activePrompt');
  private readonly continueButton = viewChild<ElementRef<HTMLButtonElement>>('continueButton');
  private focusedPrompt: PromptFocus | undefined;
  private dockedCountdown: HTMLElement | undefined;
  protected readonly takeover = computed(() => this.showTakeover() && this.store.phase() === 'takeover');
  protected readonly issueKey = computed(() => {
    const issue = this.store.issue();
    return issue && issue !== 'captureBusy' ? issueLabels[issue] : undefined;
  });
  protected readonly audioInterrupted = computed(
    () => this.showActivePrompts() && this.store.audioState().phase === 'reconnect-required',
  );
  protected readonly audioConnecting = computed(() => {
    const { phase } = this.store.audioState();
    return phase === 'starting' || phase === 'reconnecting' || phase === 'switching';
  });
  protected readonly inactivity = computed(() =>
    this.showActivePrompts() && !this.audioInterrupted() ? this.store.inactivityPrompt() : undefined,
  );

  constructor() {
    afterRenderEffect(() => {
      const hasDialog = !!this.dialog();
      if (hasDialog && !this.hadDialog) this.declineButton()?.nativeElement.focus();
      const closedDialog = this.hadDialog && !hasDialog;
      this.hadDialog = hasDialog;

      const prompt = this.activePrompt()?.nativeElement;
      const countdown = this.continueButton() ? prompt : undefined;
      // Keep the chosen edge stable while the timer ticks and focus moves between actions.
      if (countdown !== this.dockedCountdown) {
        this.dockedCountdown = countdown;
        if (countdown) this.placeCountdown(countdown);
      }
      const previous = this.focusedPrompt;
      const removedPrompt = previous && previous.element !== prompt ? previous : undefined;
      if (removedPrompt) this.focusedPrompt = undefined;

      const document = this.host.nativeElement.ownerDocument;
      if (document.activeElement !== document.body) return;
      if (closedDialog) untracked(() => this.restoreFocus.emit());
      if (!removedPrompt || removedPrompt.scope !== this.focusScope()) return;
      const session = this.store.active()?.session;
      if (session && session !== removedPrompt.session) return;
      untracked(() => {
        const origin = removedPrompt.origin;
        if (session && this.store.phase() === 'connected' && origin?.isConnected) {
          origin.focus({ preventScroll: true });
        }
        if (document.activeElement === document.body) this.restoreFocus.emit();
      });
    });
  }

  private placeCountdown(countdown: HTMLElement): void {
    const document = countdown.ownerDocument;
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement) || focused === document.body) return;
    const control = focused.getBoundingClientRect();
    const overlaps = (card: DOMRect) =>
      card.left < control.right && card.right > control.left && card.top < control.bottom && card.bottom > control.top;
    if (!overlaps(countdown.getBoundingClientRect())) return;
    countdown.classList.add('voice-countdown-top');
    if (overlaps(countdown.getBoundingClientRect())) countdown.classList.remove('voice-countdown-top');
  }

  protected rememberPromptFocus(event: FocusEvent): void {
    const document = this.host.nativeElement.ownerDocument;
    const target = event.target;
    if (!(target instanceof Node) || target === document.body) return;
    const element = this.activePrompt()?.nativeElement;
    const session = this.store.active()?.session;
    if (!element?.contains(target) || !session) {
      this.focusedPrompt = undefined;
      return;
    }
    const scope = this.focusScope();
    const previous = this.focusedPrompt;
    if (previous?.element === element && previous.session === session && previous.scope === scope) return;
    const origin = event.relatedTarget;
    this.focusedPrompt = {
      element,
      session,
      scope,
      origin: origin instanceof HTMLElement && !element.contains(origin) ? origin : undefined,
    };
  }

  protected focusCountdown(event: KeyboardEvent): void {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.repeat ||
      !event.altKey ||
      !event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.key.toLowerCase() !== 'v'
    )
      return;
    const button = this.continueButton()?.nativeElement;
    const document = this.host.nativeElement.ownerDocument;
    if (!button || !this.inactivity() || document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])'))
      return;
    event.preventDefault();
    button.focus({ preventScroll: true });
  }

  protected confirm(): void {
    void this.store.confirmTakeover();
  }

  protected decline(): void {
    this.store.declineTakeover();
  }

  protected reconnect(): void {
    void this.store.reconnectAudio();
  }

  protected keepOpen(): void {
    this.store.continueConversation();
  }
}
