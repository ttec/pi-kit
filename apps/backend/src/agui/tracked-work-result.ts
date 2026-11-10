import { type BaseEvent, EventType, type RunFinishedEvent } from '@ag-ui/core';
import { isAborted, type PendingDialog, type PiEvent, type PiMessage } from '@pi-kit/pi-adapter';
import type { PiDialogRequest, WorkIntakeEnvelope } from '@pi-kit/protocol';

export interface TrackedWorkRunRef {
  requestId: string;
  threadRef: WorkIntakeEnvelope['threadRef'];
  runId: string;
}

export interface TrackedWorkAnswer extends TrackedWorkRunRef {
  interruptId: string;
  value: string;
}

export interface TrackedWorkQuestion {
  interruptId: string;
  text: string;
  answer: { type: 'text' } | { type: 'select'; options: string[] };
}

/** The identity comes from the runner and intake. Text and options are untrusted agent output. */
export type TrackedWorkResult = TrackedWorkRunRef &
  (
    | { status: 'completed'; summary: string }
    | { status: 'failed'; summary: string }
    | { status: 'inputNeeded'; questions: TrackedWorkQuestion[] }
  );

const MAX_SUMMARY = 500;
const MAX_QUESTIONS = 4;

export function isTrackedWorkQuestion(request: PiDialogRequest | undefined): request is PiDialogRequest {
  return (
    request?.tool === 'ask_user' &&
    request.source === undefined &&
    (request.method === 'input' || request.method === 'select') &&
    (request.expiresAt === undefined || request.expiresAt > Date.now())
  );
}

/** Reduces one real runner stream, omitting snapshots, tools, and later inputs in the same SDK run. */
export class TrackedWorkResultObserver {
  private terminal?: BaseEvent;
  private summary = '';
  private userMessages = 0;

  constructor(
    private readonly ref: TrackedWorkRunRef,
    private readonly expectedUserMessages: 0 | 1,
  ) {}

  noteSessionEvent(event: PiEvent): void {
    if (event.type !== 'message_end') return;
    const message = event['message'] as PiMessage | undefined;
    if (message?.role === 'user') this.userMessages++;
    if (message?.role !== 'assistant' || !Array.isArray(message['content'])) return;
    this.summary = '';
    for (const part of message['content']) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue;
      this.summary += part.text.slice(0, MAX_SUMMARY - this.summary.length);
      if (this.summary.length === MAX_SUMMARY) break;
    }
  }

  note(event: BaseEvent): void {
    if (event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR) {
      this.terminal = event;
    }
  }

  result(submitted: boolean, pendingDialogs: () => readonly PendingDialog[]): TrackedWorkResult | undefined {
    if (this.userMessages > this.expectedUserMessages || !this.terminal || isAborted(this.terminal)) return;
    if (this.terminal.type === EventType.RUN_ERROR) {
      return { ...this.ref, status: 'failed', summary: 'The work run failed.' };
    }
    if (!submitted || this.userMessages !== this.expectedUserMessages) return;
    const { outcome } = this.terminal as RunFinishedEvent;
    if (outcome?.type === 'success') {
      return { ...this.ref, status: 'completed', summary: this.summary.trim() };
    }
    if (outcome?.type !== 'interrupt') return;

    const questions: TrackedWorkQuestion[] = [];
    const pending = pendingDialogs();
    for (const { id } of outcome.interrupts) {
      if (questions.length === MAX_QUESTIONS) break;
      const request = pending.find((dialog) => dialog.id === id)?.request;
      if (!isTrackedWorkQuestion(request)) continue;
      const { method, title, options } = request;
      if (method === 'input') {
        questions.push({ interruptId: id, text: title.slice(0, MAX_SUMMARY), answer: { type: 'text' } });
      } else if (
        method === 'select' &&
        options?.length &&
        options.length <= 12 &&
        options.every((value) => value.length <= 120)
      ) {
        questions.push({
          interruptId: id,
          text: title.slice(0, MAX_SUMMARY),
          answer: { type: 'select', options: [...options] },
        });
      }
    }
    if (questions.length) return { ...this.ref, status: 'inputNeeded', questions };
    return;
  }
}
