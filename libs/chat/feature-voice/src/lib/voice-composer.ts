import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injectable,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { ChatState, CopilotChatInput } from '@copilotkit/angular';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { PkComposerWell } from '@pi-kit/design-system';
import { TranslocoPipe } from '@pi-kit/i18n';
import { VoiceSubmitTextParamsSchema, type VoiceChatRef } from '@pi-kit/protocol';
import { sameVoiceRef } from './voice-view-ports';

/** Satisfies the input's presentation contract. Both slots forward exact text to the voice facade. */
@Injectable()
class VoiceInputState extends ChatState {
  override readonly inputValue = signal('');
  override changeInput(value: string): void {
    this.inputValue.set(value);
  }
  override submitInput(): void {
    // The library's default submit trims text. Only the voice-specific slot is bound to sending.
  }
}

const inputLabels = {
  sending: 'chat.voiceConversationView.composer.sending',
  unknown: 'chat.voiceConversationView.composer.unknown',
  rejected: 'chat.voiceConversationView.composer.rejected',
  stored: 'chat.voiceConversationView.composer.stored',
  applied: 'chat.voiceConversationView.composer.applied',
} as const;

@Component({
  selector: 'pk-voice-composer',
  imports: [CopilotChatInput, PkComposerWell, TranslocoPipe],
  providers: [VoiceInputState, { provide: ChatState, useExisting: VoiceInputState }],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let result = pending();
    <p class="sr-only" role="status" aria-atomic="true">
      {{ result ? (receiptLabel(result.state, !!result.receipt) | transloco) : '' }}
    </p>
    @if (result; as receipt) {
      <div data-testid="voice-input-status" class="mb-2 rounded-box border border-base-300 bg-base-100 p-3 text-sm">
        <p class="font-medium">{{ receiptLabel(receipt.state, !!receipt.receipt) | transloco }}</p>
        @if (receipt.state === 'unknown') {
          <p class="mt-1 opacity-80">{{ 'chat.voiceConversationView.composer.unknownHelp' | transloco }}</p>
          <blockquote
            class="my-2 max-h-28 overflow-auto whitespace-pre-wrap wrap-anywhere border-s-2 border-base-300 ps-2"
            [textContent]="receipt.text"
          ></blockquote>
          <div class="flex flex-wrap gap-2">
            <button
              class="btn btn-sm"
              type="button"
              data-testid="voice-retry-input"
              [disabled]="!connected()"
              (click)="retry()"
            >
              {{ 'chat.voiceConversationView.composer.retry' | transloco }}
            </button>
            <button
              class="btn btn-sm btn-ghost"
              type="button"
              data-testid="voice-dismiss-input"
              [disabled]="!connected()"
              (click)="dismiss(receipt.inputId)"
            >
              {{ 'chat.voiceConversationView.composer.dismiss' | transloco }}
            </button>
          </div>
        } @else if (receipt.state === 'rejected') {
          <button
            class="btn btn-sm btn-ghost mt-2"
            type="button"
            [disabled]="!enabled() || draft().length > 0"
            (click)="restore(receipt.inputId, receipt.text)"
          >
            {{ 'chat.voiceConversationView.composer.restore' | transloco }}
          </button>
        }
      </div>
    }
    <pk-composer-well>
      <copilot-chat-input [autoFocus]="false" [value]="draft()">
        <ng-template #textArea>
          <label for="voice-message-input" class="block px-3 pt-2 text-sm font-medium">
            {{ 'chat.voiceConversationView.composer.field' | transloco }}
          </label>
          <textarea
            #field
            id="voice-message-input"
            rows="2"
            data-testid="voice-text"
            [disabled]="!enabled()"
            [value]="draft()"
            [attr.aria-invalid]="invalid() || null"
            (input)="update(field.value)"
            (keydown)="onKey($event)"
          ></textarea>
        </ng-template>
        <ng-template #toolbar>
          <div class="flex flex-wrap items-center justify-between gap-2 px-3 pb-2">
            @if (!connected()) {
              <span class="text-sm opacity-75">{{
                'chat.voiceConversationView.composer.connectedOnly' | transloco
              }}</span>
            } @else if (invalid()) {
              <span class="text-sm text-error" role="status">{{
                'chat.voiceConversationView.composer.invalid' | transloco
              }}</span>
            }
            <button
              type="button"
              class="btn btn-primary btn-sm ms-auto"
              data-testid="voice-send"
              [disabled]="!enabled() || !draft().trim() || invalid()"
              (click)="send()"
            >
              {{ 'chat.voiceConversationView.composer.send' | transloco }}
            </button>
          </div>
        </ng-template>
      </copilot-chat-input>
    </pk-composer-well>
  `,
  styles: `
    :host {
      display: block;
    }
    textarea {
      display: block;
      width: 100%;
      min-height: 3.25rem;
      max-height: 12rem;
      padding: 0.6rem 0.75rem;
      resize: vertical;
      overflow-wrap: anywhere;
      border: 0;
      background: transparent;
    }
    textarea:focus-visible {
      outline-offset: -2px;
    }
  `,
})
export class VoiceComposer {
  readonly ref = input.required<VoiceChatRef>();
  private readonly store = inject(VoiceConversationStore);
  private readonly state = inject(VoiceInputState);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  protected readonly draft = this.state.inputValue;
  protected receiptLabel(state: keyof typeof inputLabels, stored: boolean): string {
    return state === 'unknown' && stored ? 'chat.voiceConversationView.composer.storedUnknown' : inputLabels[state];
  }
  protected readonly ownsSession = computed(() => sameVoiceRef(this.store.active()?.session.voiceChatRef, this.ref()));
  protected readonly connected = computed(() => this.ownsSession() && this.store.phase() === 'connected');
  protected readonly enabled = computed(() => this.connected() && this.store.canSendText());
  protected readonly pending = computed(() => (this.ownsSession() ? this.store.pendingInput() : undefined));
  protected readonly invalid = computed(
    () => !!this.draft().trim() && !VoiceSubmitTextParamsSchema.shape.text.safeParse(this.draft()).success,
  );

  protected update(value: string): void {
    this.state.changeInput(value);
  }

  protected onKey(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    this.send();
  }

  protected send(): void {
    const text = this.draft();
    if (!this.enabled() || !text.trim() || this.invalid()) return;
    void this.store.sendText(text).then(() => {
      this.restoreFocus(this.pending()?.state === 'unknown' ? 'voice-retry-input' : undefined);
    });
    this.update('');
  }

  protected retry(): void {
    const previous = this.pending();
    if (!this.connected() || previous?.state !== 'unknown') return;
    void this.store.retryText().then(() => {
      if (this.pending()?.inputId !== previous.inputId) return;
      this.restoreFocus(this.pending()?.state === 'unknown' ? 'voice-retry-input' : undefined);
    });
  }

  protected dismiss(inputId: string): void {
    if (!this.connected()) return;
    this.store.dismissInputStatus(inputId);
    this.restoreFocus();
  }

  protected restore(inputId: string, text: string): void {
    if (!this.enabled() || this.draft()) return;
    this.update(text);
    this.dismiss(inputId);
  }

  private restoreFocus(control?: string): void {
    if (this.destroyRef.destroyed) return;
    afterNextRender(
      () => {
        const document = this.host.nativeElement.ownerDocument;
        const focused = document.activeElement;
        if (focused !== document.body && !(focused?.matches(':disabled') && this.host.nativeElement.contains(focused)))
          return;
        const next = control
          ? this.host.nativeElement.querySelector<HTMLElement>(`[data-testid="${control}"]`)
          : this.field()?.nativeElement;
        next?.focus({ preventScroll: true });
      },
      { injector: this.injector },
    );
  }
}
