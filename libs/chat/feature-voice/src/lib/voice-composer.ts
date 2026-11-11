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
import { PkComposerWell, PkIcon } from '@pi-kit/design-system';
import { TranslocoPipe } from '@pi-kit/i18n';
import { VoiceSubmitTextParamsSchema, type VoiceChatRef } from '@pi-kit/protocol';
import { injectVoiceSessionActions, voiceStatusLabels } from './voice-session-actions';
import type { VoiceConversationDetails } from './voice-view-ports';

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
  imports: [CopilotChatInput, PkComposerWell, PkIcon, TranslocoPipe],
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
    @if (captureStatus(); as status) {
      <p class="mb-2 flex items-center gap-2 text-sm" data-testid="voice-capture-status">
        @if (actions.status() === 'ready') {
          <span class="size-2 rounded-full bg-success" aria-hidden="true"></span>
        }
        {{ status | transloco }}
      </p>
    }
    <div class="relative">
      <pk-composer-well [class.opacity-50]="!connected() || connecting()">
        <copilot-chat-input [autoFocus]="false" [value]="draft()">
          <ng-template #textArea>
            <label for="voice-message-input" class="sr-only">
              {{ 'chat.voiceConversationView.composer.field' | transloco }}
            </label>
            <textarea
              #field
              id="voice-message-input"
              rows="2"
              [attr.placeholder]="'chat.voiceConversationView.composer.field' | transloco"
              autocomplete="off"
              data-testid="voice-text"
              [disabled]="!enabled()"
              [value]="draft()"
              [attr.aria-invalid]="invalid() || null"
              (input)="update(field.value)"
              (keydown)="onKey($event)"
            ></textarea>
          </ng-template>
          <ng-template #toolbar>
            <div class="pk-toolbar compact voice-toolbar">
              @if (fixedFields().length) {
                <dl class="voice-models t-xs" data-testid="voice-model-metadata">
                  @for (field of fixedFields(); track field.label) {
                    <div class="voice-model">
                      <dt class="muted">{{ field.label }}</dt>
                      <dd>{{ field.value }}</dd>
                    </div>
                  }
                </dl>
              }
              @if (connected() && invalid()) {
                <span class="text-sm text-error" role="status">{{
                  'chat.voiceConversationView.composer.invalid' | transloco
                }}</span>
              }
              <button
                type="button"
                class="pk-send ms-auto"
                data-testid="voice-send"
                [attr.aria-label]="'chat.voiceConversationView.composer.send' | transloco"
                [title]="'chat.voiceConversationView.composer.send' | transloco"
                [disabled]="!enabled() || !draft().trim() || invalid()"
                (click)="send()"
              >
                <pk-icon name="arrow-up" />
              </button>
            </div>
          </ng-template>
        </copilot-chat-input>
      </pk-composer-well>
      @if (connecting()) {
        <div class="voice-composer-overlay" data-testid="voice-composer-overlay">
          <p class="text-sm font-medium">{{ statusLabels.connecting | transloco }}</p>
        </div>
      } @else if (actions.canStart()) {
        @let action =
          (actions.resume()
            ? 'chat.voiceConversationView.controls.resume'
            : 'chat.voiceConversationView.controls.start'
          ) | transloco;
        <div class="voice-composer-overlay" data-testid="voice-composer-overlay">
          <button
            class="btn btn-primary btn-sm"
            type="button"
            data-testid="voice-composer-play"
            (click)="actions.start()"
          >
            <pk-icon name="play" size="16" />
            {{ action }}
          </button>
          <p class="text-sm">{{ 'chat.voiceConversationView.composer.startToType' | transloco }}</p>
        </div>
      } @else if (!connected() && ownsSession()) {
        <div class="voice-composer-overlay">
          <p class="text-sm">{{ 'chat.voiceConversationView.composer.connectedOnly' | transloco }}</p>
        </div>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
    }
    textarea {
      field-sizing: content;
      min-height: 60px;
      max-height: 200px;
    }
    .voice-composer-overlay {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
      padding-inline: 0.75rem;
      border-radius: var(--radius-box);
      background: color-mix(in oklab, var(--color-base-100) 66%, transparent);
      text-align: center;
    }
    .voice-toolbar,
    .voice-models {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
    .voice-toolbar {
      align-items: center;
    }
    .voice-model {
      display: flex;
      flex-wrap: wrap;
      column-gap: 0.35rem;
      padding: 0.25rem 0.5rem;
      border: 1px solid var(--color-base-300);
      border-radius: var(--radius-field);
      overflow-wrap: anywhere;
    }
  `,
})
export class VoiceComposer {
  readonly ref = input.required<VoiceChatRef>();
  readonly fixedFields = input<VoiceConversationDetails['fixedFields']>([]);
  private readonly store = inject(VoiceConversationStore);
  private readonly state = inject(VoiceInputState);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');
  protected readonly actions = injectVoiceSessionActions(this.ref);
  protected readonly statusLabels = voiceStatusLabels;
  protected readonly draft = this.state.inputValue;
  protected receiptLabel(state: keyof typeof inputLabels, stored: boolean): string {
    return state === 'unknown' && stored ? 'chat.voiceConversationView.composer.storedUnknown' : inputLabels[state];
  }
  protected readonly ownsSession = this.actions.active;
  protected readonly connected = computed(() => this.ownsSession() && this.store.phase() === 'connected');
  protected readonly connecting = computed(() => this.actions.status() === 'connecting');
  protected readonly captureStatus = computed(() => {
    const status = this.actions.status();
    if (status === 'ready' || status === 'muted' || status === 'reconnecting' || status === 'disconnected')
      return voiceStatusLabels[status];
    return undefined;
  });
  protected readonly enabled = computed(() => this.connected() && !this.connecting() && this.store.canSendText());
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
