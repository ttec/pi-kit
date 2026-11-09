import { TranslocoPipe } from '@pi-kit/i18n';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  signal,
  viewChild,
} from '@angular/core';
import type { QueueItem, StableQueueTarget } from '@pi-kit/protocol';
import { ChatStore } from '@pi-kit/chat/data';
import { PkIcon } from '@pi-kit/design-system';

interface QueueDraft {
  target: StableQueueTarget;
  text: string;
}

/**
 * The queue bar (doc/docs/design-system.md "Queue bar"): the messages pi holds for the running turn, docked
 * onto the composer's well as one unit. pi's queue is the truth (`pi.queue` events, read again from the session after a reload and after
 * every action), so what the bar lists is what pi will deliver: steering messages first, then follow-ups.
 *
 * A row offers Steer now (a follow-up only), Edit (out of the queue, back into the composer) and Remove; the header offers Merge and
 * Clear all. On a phone Steer now and Edit sit behind a tap on the row.
 */
@Component({
  imports: [TranslocoPipe, PkIcon],
  selector: 'pk-queue-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (rows().length > 0 || blocked()) {
      <div class="pk-queue" role="region" [attr.aria-label]="'chat.queueBar.queuedMessages' | transloco">
        <div class="head">
          <b>{{ 'chat.queueBar.queued' | transloco }}</b>
          <span class="count" data-testid="queue-count">{{ rows().length }}</span>
          <span class="rule ml-1" [title]="'chat.queueBar.aSteerIsDeliveredAfterTheCurrent' | transloco">{{
            'chat.queueBar.steerGoesAfterThisTurnFollowUp' | transloco
          }}</span>
          @if (!blocked()) {
            <button
              type="button"
              class="link link-hover ml-auto"
              [title]="'chat.queueBar.joinTheQueuedMessagesIntoOneSteer' | transloco"
              [disabled]="rows().length < 2"
              (click)="chat.mergeQueued()"
            >
              {{ 'chat.queueBar.merge' | transloco }}
            </button>
            <button
              type="button"
              class="link link-hover"
              [title]="'chat.queueBar.removeEveryQueuedMessage' | transloco"
              (click)="chat.clearQueued()"
            >
              {{ 'chat.queueBar.clearAll' | transloco }}
            </button>
          }
        </div>
        @if (blocked()) {
          <div class="flex items-center justify-between gap-2 px-2 py-1">
            <p role="status" class="text-sm">{{ 'chat.queueBar.queueUnavailable' | transloco }}</p>
            <button type="button" class="btn btn-ghost btn-sm" (click)="chat.loadQueue()">
              {{ 'chat.queueBar.refreshQueue' | transloco }}
            </button>
          </div>
        }
        @for (row of rows(); track row.stable?.queueEntryId ?? row.kind + ':' + row.index + ':' + row.text) {
          <div class="item" [class.open]="open() === rowKey(row)" data-testid="queue-row" [attr.data-kind]="row.kind">
            <div class="row">
              <span class="kind" [class.steer]="row.kind === 'steer'">{{
                row.kind === 'steer' ? ('chat.queueBar.steer' | transloco) : ('chat.queueBar.followUp' | transloco)
              }}</span>
              <!-- The text is the row's one control for the phone's tap-to-open strip (a button, so the keyboard reaches it too). -->
              @if (blocked()) {
                <span class="txt" [title]="row.text">{{ row.text }}</span>
              } @else {
                <button
                  type="button"
                  class="txt"
                  [title]="row.text"
                  [attr.aria-expanded]="open() === rowKey(row)"
                  (click)="toggle(row)"
                >
                  {{ row.text }}
                </button>
                <div class="acts">
                  @if (row.kind === 'followUp') {
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      [title]="'chat.queueBar.deliverAfterTheCurrentTurnInsteadOf' | transloco"
                      (click)="chat.steerQueued(row)"
                    >
                      {{ 'chat.queueBar.steerNow' | transloco }}
                    </button>
                  }
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    [title]="
                      (row.stable ? 'chat.queueBar.editQueuedMessage' : 'chat.queueBar.putTheTextBackInTheComposer')
                        | transloco
                    "
                    [disabled]="!!editing()"
                    (click)="edit(row, $event)"
                  >
                    {{ 'chat.queueBar.edit' | transloco }}
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm btn-square"
                    [title]="'chat.queueBar.remove' | transloco"
                    [attr.aria-label]="'chat.queueBar.remove' | transloco"
                    (click)="chat.removeQueued(row)"
                  >
                    <pk-icon name="close" size="14" />
                  </button>
                </div>
              }
            </div>
            @if (!blocked()) {
              <div class="more">
                @if (row.kind === 'followUp') {
                  <button type="button" class="btn btn-sm" (click)="chat.steerQueued(row)">
                    {{ 'chat.queueBar.steerNow' | transloco }}
                  </button>
                }
                <button type="button" class="btn btn-sm" [disabled]="!!editing()" (click)="edit(row, $event)">
                  {{ 'chat.queueBar.edit' | transloco }}
                </button>
              </div>
            }
          </div>
        }
      </div>
    }
    @if (editing(); as draft) {
      <div #queueEditor class="mt-2 rounded-box border border-base-300 bg-base-100 p-3" data-testid="queue-editor">
        <label class="block">
          <span class="font-semibold">{{ 'chat.queueBar.editQueuedMessage' | transloco }}</span>
          <textarea
            #queueDraft
            class="textarea mt-1 w-full"
            rows="3"
            [value]="draft.text"
            [readOnly]="saving()"
            (input)="setEditText(queueDraft.value)"
          ></textarea>
        </label>
        <p class="text-sm opacity-80">{{ 'chat.queueBar.queuedEditMayProgress' | transloco }}</p>
        <div class="mt-2 flex justify-end gap-2">
          <button type="button" class="btn btn-ghost btn-sm" [disabled]="saving()" (click)="cancelEdit()">
            {{ 'chat.queueBar.cancelQueueEdit' | transloco }}
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            [disabled]="saving() || blocked() || !draft.text.trim()"
            (click)="saveEdit(draft)"
          >
            {{ 'chat.queueBar.saveQueueEdit' | transloco }}
          </button>
        </div>
      </div>
    }
  `,
})
export class QueueBar {
  protected readonly chat = inject(ChatStore);
  protected readonly rows = computed<QueueItem[]>(() => this.chat.queueRows());
  protected readonly blocked = computed(() => this.chat.queue().editingBlocked === true);
  protected readonly open = signal<string | undefined>(undefined);
  private readonly draft = signal<QueueDraft | undefined>(undefined);
  private readonly draftInput = viewChild<ElementRef<HTMLTextAreaElement>>('queueDraft');
  private readonly editor = viewChild<ElementRef<HTMLElement>>('queueEditor');
  private readonly injector = inject(Injector);
  private opener?: HTMLButtonElement;
  protected readonly saving = signal(false);
  protected readonly editing = computed(() => {
    const draft = this.draft();
    return draft && draft.target.threadRef.threadId === this.chat.threadId() ? draft : undefined;
  });

  protected rowKey(row: QueueItem): string {
    return row.stable?.queueEntryId ?? `${row.kind}:${row.index}`;
  }

  protected toggle(row: QueueItem): void {
    const key = this.rowKey(row);
    this.open.update((current) => (current === key ? undefined : key));
  }

  protected edit(row: QueueItem, event: Event): void {
    if (this.blocked() || row.editingBlocked) return;
    if (!row.stable) {
      void this.chat.editQueued(row);
      return;
    }
    if (event.currentTarget instanceof HTMLButtonElement) this.opener = event.currentTarget;
    this.draft.set({ target: row.stable, text: row.text });
    afterNextRender({ write: () => this.draftInput()?.nativeElement.focus() }, { injector: this.injector });
  }

  protected setEditText(text: string): void {
    this.draft.update((draft) => draft && { ...draft, text });
  }

  protected cancelEdit(): void {
    const editor = this.editor()?.nativeElement;
    const restoreFocus =
      editor &&
      (editor.ownerDocument.activeElement === editor.ownerDocument.body ||
        editor.contains(editor.ownerDocument.activeElement));
    const opener = this.opener;
    this.opener = undefined;
    this.draft.set(undefined);
    if (restoreFocus) {
      afterNextRender(
        {
          write: () => {
            if (opener?.isConnected) opener.focus();
            else this.chat.focusComposer();
          },
        },
        { injector: this.injector },
      );
    }
  }

  protected async saveEdit(draft: QueueDraft): Promise<void> {
    if (this.saving() || this.blocked() || !draft.text.trim()) return;
    this.saving.set(true);
    try {
      if ((await this.chat.saveQueueEdit(draft.target, draft.text)) && this.draft() === draft) this.cancelEdit();
    } finally {
      this.saving.set(false);
    }
  }
}
