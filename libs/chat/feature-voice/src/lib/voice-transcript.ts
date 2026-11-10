import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterEveryRender,
  computed,
  inject,
  input,
  output,
  type OnChanges,
  type SimpleChanges,
} from '@angular/core';
import { CopilotChatAssistantMessage, CopilotChatMessageView, CopilotChatUserMessage } from '@copilotkit/angular';
import type { Message } from '@ag-ui/client';
import { Prose } from '@pi-kit/chat/ui';
import { PkTurn } from '@pi-kit/design-system';
import { Language, TranslocoPipe } from '@pi-kit/i18n';
import type { HistoryPage } from '@pi-kit/protocol';
import { VoiceWorkRouting, type VoiceWorkRef } from './voice-view-ports';
import { deliveryLabels, workChat } from './voice-work-presentation';

@Component({
  selector: 'pk-voice-transcript',
  imports: [CopilotChatMessageView, CopilotChatUserMessage, CopilotChatAssistantMessage, Prose, PkTurn, TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'pk-messages' },
  template: `
    @let history = page();
    <section class="pk-measure" aria-labelledby="voice-transcript-heading" data-testid="voice-transcript">
      <h2 id="voice-transcript-heading" class="sr-only">
        {{ 'chat.voiceConversationView.view.history' | transloco }}
      </h2>
      @if (status() === 'loading') {
        <p class="py-16 text-center text-sm text-muted" role="status">
          {{ 'chat.voiceConversationView.view.loadingHistory' | transloco }}
        </p>
      } @else if (status() === 'unavailable') {
        <p class="py-16 text-center text-sm" role="status">
          {{ 'chat.voiceConversationView.view.unavailableHistory' | transloco }}
        </p>
      } @else if (!history?.items?.length) {
        <p class="py-16 text-center text-sm text-muted">
          {{ 'chat.voiceConversationView.view.emptyHistory' | transloco }}
        </p>
      } @else {
        @if (history?.nextCursor) {
          <button type="button" class="btn btn-sm" [disabled]="loadingOlder()" (click)="olderRequested.emit()">
            {{ 'chat.voiceConversationView.view.loadOlder' | transloco }}
          </button>
        }
        <ol class="list-none p-0">
          @for (row of rows(); track row.item.id) {
            <li class="pk-virtual-row">
              @if (row.messages) {
                <copilot-chat-message-view
                  [messages]="row.messages"
                  [userMessageTemplate]="userMessage"
                  [assistantMessageTemplate]="assistantMessage"
                />
              } @else if (row.item.handoff; as handoff) {
                @let chat = destination(handoff.threadRef);
                <details class="pk-work-row single my-4" [class.border-error]="handoff.status === 'failed'">
                  <summary class="wrap-anywhere">
                    <span class="chev" aria-hidden="true">›</span>
                    <span>
                      <strong>{{ 'chat.voiceConversationView.view.handoff' | transloco }}</strong>
                      @if (row.item.timestamp; as timestamp) {
                        · <time [attr.datetime]="timestamp">{{ date(timestamp) }}</time>
                      }
                      @if (chat) {
                        · {{ chat.instanceName }} / {{ chat.projectName }} / {{ chat.title }}
                      }
                      · {{ labels[handoff.status] | transloco }}
                      @if (row.summary) {
                        · {{ row.summary }}
                      }
                    </span>
                  </summary>
                  <div class="body">
                    <p class="mt-2 whitespace-pre-wrap wrap-anywhere" [textContent]="row.item.text"></p>
                    <p class="mt-2 wrap-anywhere">
                      <span>{{ 'chat.voiceConversationView.view.handoffId' | transloco }}</span>
                      <code>{{ handoff.requestId }}</code>
                    </p>
                    @if (chat) {
                      <button type="button" class="btn btn-sm mt-2" (click)="openWork(chat.chatRef)">
                        {{ 'chat.voiceConversationView.routing.open' | transloco }}
                      </button>
                    } @else {
                      <p class="mt-2 opacity-80">
                        {{ 'chat.voiceConversationView.view.targetUnavailable' | transloco }}
                      </p>
                    }
                  </div>
                </details>
              } @else {
                <div class="my-4 text-sm">
                  <p class="font-medium">
                    {{ row.item.agent?.name || ('chat.voiceConversationView.view.note' | transloco) }}
                  </p>
                  <p class="whitespace-pre-wrap wrap-anywhere" [textContent]="row.item.text"></p>
                </div>
              }
            </li>
          }
        </ol>
      }
    </section>

    <ng-template #userMessage let-message="message">
      <pk-turn role="user">
        <p class="sr-only">{{ 'chat.voiceConversationView.view.user' | transloco }}</p>
        <copilot-chat-user-message [message]="message">
          <ng-template #toolbar />
          <ng-template #messageRenderer let-content="content">
            <div class="pk-user prose wrap-anywhere" [textContent]="content"></div>
          </ng-template>
        </copilot-chat-user-message>
      </pk-turn>
    </ng-template>
    <ng-template #assistantMessage let-message="message">
      <pk-turn role="pi">
        <p class="sr-only">{{ 'chat.voiceConversationView.view.assistant' | transloco }}</p>
        <copilot-chat-assistant-message [message]="message" [toolbarVisible]="false">
          <ng-template #markdownRenderer let-content="content">
            <pk-prose [text]="content" />
          </ng-template>
        </copilot-chat-assistant-message>
      </pk-turn>
    </ng-template>
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
      padding: 24px var(--pk-gutter) 1rem;
    }
    pk-prose {
      overflow-wrap: anywhere;
    }
  `,
})
export class VoiceTranscript implements OnChanges {
  readonly visit = input.required<number>();
  readonly page = input<HistoryPage>();
  readonly status = input.required<'loading' | 'ready' | 'unavailable'>();
  readonly loadingOlder = input(false);
  readonly olderRequested = output<void>();
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly destroyRef = inject(DestroyRef);
  private scroller?: HTMLElement;
  private renderedVisit?: number;
  private scrollToEnd = false;
  private anchor?: { row: Element; top: number };
  private scrollTop = 0;
  private readonly routing = inject(VoiceWorkRouting, { optional: true });
  private readonly language = inject(Language);
  private readonly timeFormat = computed(() => new Intl.DateTimeFormat(this.language.locale(), { timeStyle: 'short' }));
  private readonly routingActivity = computed(() => {
    const ref = this.page()?.chatRef;
    return ref?.type === 'voice' ? this.routing?.activity(ref) : undefined;
  });
  protected readonly labels = deliveryLabels;
  protected readonly rows = computed(
    () =>
      this.page()?.items.map((item) => ({
        item,
        summary: item.handoff ? item.text.trim().split(/\s+/, 3).join(' ') : '',
        messages:
          item.type === 'message' && item.role !== 'system'
            ? [{ id: item.id, role: item.role, content: item.text } satisfies Message]
            : undefined,
      })) ?? [],
  );

  constructor() {
    afterEveryRender(() => this.restoreScroll());
    this.destroyRef.onDestroy(() => {
      this.scroller?.removeEventListener('scroll', this.onScroll);
      this.scroller?.removeEventListener('wheel', this.onWheel);
    });
  }

  ngOnChanges(changes: SimpleChanges): void {
    const page = this.page();
    if (!page || !changes['page'] || this.status() !== 'ready') return;
    if (this.renderedVisit !== this.visit()) {
      this.scrollToEnd = true;
      return;
    }
    const scroller = this.scroller;
    if (!scroller) return;
    const previous = changes['page'].previousValue as HistoryPage | undefined;
    const firstId = previous?.items[0]?.id;
    const firstRow = this.host.querySelector('ol > li');
    if (firstRow && firstId && page.items.findIndex(({ id }) => id === firstId) > 0) {
      this.anchor = { row: firstRow, top: firstRow.getBoundingClientRect().top };
    } else if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2) {
      this.scrollToEnd = true;
    }
  }

  private restoreScroll(): void {
    if (!this.scroller) {
      this.scroller = this.host.closest<HTMLElement>('[cdkscrollable]') ?? undefined;
      this.scroller?.addEventListener('scroll', this.onScroll, { passive: true });
      this.scroller?.addEventListener('wheel', this.onWheel, { passive: true });
    }
    const scroller = this.scroller;
    if (!scroller) return;
    if (this.scrollToEnd) {
      scroller.scrollTop = scroller.scrollHeight;
      this.renderedVisit = this.visit();
    } else if (this.anchor?.row.isConnected) {
      scroller.scrollTop += this.anchor.row.getBoundingClientRect().top - this.anchor.top;
    } else {
      return;
    }
    this.scrollTop = scroller.scrollTop;
    this.scrollToEnd = false;
    this.anchor = undefined;
  }

  private readonly onScroll = (): void => {
    const top = this.scroller?.scrollTop ?? 0;
    const movingUp = top < this.scrollTop;
    this.scrollTop = top;
    if (movingUp && top <= 120) this.requestOlder();
  };

  private readonly onWheel = (event: WheelEvent): void => {
    if (event.deltaY < 0 && (this.scroller?.scrollTop ?? 0) <= 120) this.requestOlder();
  };

  private requestOlder(): void {
    if (this.page()?.nextCursor && !this.loadingOlder()) this.olderRequested.emit();
  }

  protected destination(ref: Pick<VoiceWorkRef, 'instanceId' | 'threadId'>) {
    return workChat(this.routingActivity(), ref);
  }

  protected openWork(ref: VoiceWorkRef): void {
    this.routing?.openWork(ref);
  }

  protected date(value: string): string {
    return this.timeFormat().format(new Date(value));
  }
}
