import type { AgentMessage } from '@earendil-works/pi-agent-core' with { 'resolution-mode': 'import' };
import {
  TrackedQueueSnapshotSchema,
  mergeQueue,
  type QueueKind,
  type QueueSnapshot,
  type StableQueueTarget,
  type TrackedQueueEdit,
  type TrackedQueueEntry,
} from '@pi-kit/protocol';
import { QueueStaleError, type PiImage } from './session-queue';
import { sameSdkQueue, type SdkQueueState, type SdkQueueStorage } from './sdk-queue-storage';

export type PiQueueIdentity = Readonly<
  Pick<TrackedQueueEntry, 'requestId' | 'queueEntryId'> & {
    attemptId: string;
    threadRef: StableQueueTarget['threadRef'];
  }
>;

export type PiQueueChange = TrackedQueueEdit;

export interface PiQueueReplacement {
  text: string;
  images: PiImage[];
  kind: QueueKind;
}

/** Trusted host operations. The commit must call exclude synchronously before returning. */
export interface PiQueueEditor {
  assertAccepted(identities: readonly PiQueueIdentity[]): void;
  commit(
    identities: readonly PiQueueIdentity[],
    replacement: PiQueueReplacement | undefined,
    exclude: () => void,
  ): void;
}

type QueueBinding = { identity?: PiQueueIdentity; accepted?: boolean; signal: AbortSignal };
type Metadata = Pick<QueueSnapshot, 'tracked' | 'trackedRows'>;
type QueueKey = 'steering' | 'followUp';
const keys = ['steering', 'followUp'] as const;

interface Row {
  message: AgentMessage;
  kind: QueueKind;
  text: string;
  images: PiImage[];
  binding?: QueueBinding;
}

/** Reads the SDK's exact object order. The display mirror is required only to align existing queue rows. */
export class WorkSdkQueue {
  private readonly previewed = new WeakSet<AgentMessage>();
  private readonly excluded = new WeakSet<object>();
  private last?: SdkQueueState;
  private revision = 0;

  constructor(
    private readonly storage: SdkQueueStorage,
    private readonly bindingOf: (message: AgentMessage) => QueueBinding | undefined,
    private readonly release: (message: AgentMessage) => void,
    private readonly assertLive: () => void,
  ) {}

  preview(messages: AgentMessage[]): void {
    for (const message of messages) this.previewed.add(message);
  }

  assertNotExcluded(message: object): void {
    if (this.excluded.has(message)) throw new QueueStaleError();
  }

  metadata(): Metadata | undefined {
    return this.currentView()?.metadata;
  }

  private currentView() {
    try {
      this.assertLive();
      return this.view();
    } catch {
      return;
    }
  }

  inputs(): Record<QueueKey, { text: string; images: PiImage[] }[]> | undefined {
    const rows = this.currentView()?.rows;
    if (!rows) return;
    const copy = (key: QueueKey) => rows[key].map(({ text, images }) => ({ text, images }));
    return { steering: copy('steering'), followUp: copy('followUp') };
  }

  edit(change: PiQueueChange, editor: PiQueueEditor): boolean {
    this.assertLive();
    const view = this.view();
    if (!view?.metadata?.tracked) throw new QueueStaleError();
    const { before, rows } = view;
    const { target } = change;
    const { tracked } = view.metadata;
    const all = [...rows.steering, ...rows.followUp];
    const item = all.find((row) => row.binding?.identity?.queueEntryId === target.queueEntryId);
    if (
      !item ||
      tracked.revision !== target.expectedRevision ||
      tracked.threadRef.threadId !== target.threadRef.threadId ||
      tracked.threadRef.instanceId !== target.threadRef.instanceId
    )
      throw new QueueStaleError();
    const selected = change.kind === 'clear' || change.kind === 'merge' ? all : [item];
    const assertUnexposed = () => {
      if (
        selected.some(
          ({ message, binding }) =>
            this.previewed.has(message) || this.excluded.has(message) || binding?.signal.aborted,
        )
      )
        throw new QueueStaleError();
    };
    assertUnexposed();
    const identities = selected.flatMap(({ binding }) => {
      if (!binding) return [];
      if (!binding.accepted || !binding.identity) throw new QueueStaleError();
      return [binding.identity];
    });
    const remaining = (key: QueueKey) => rows[key].filter((row) => !selected.includes(row));
    const next = { steering: remaining('steering'), followUp: remaining('followUp') };
    if (change.kind === 'promote') {
      editor.assertAccepted(identities);
      if (item.kind === 'steer') return false;
      assertUnexposed();
      next.steering.push(item);
      this.install(before, next);
      return true;
    }

    const merged = change.kind === 'merge' ? mergeQueue(before.texts) : undefined;
    if (change.kind === 'merge' && !merged) throw new QueueStaleError();
    const replacement =
      change.kind === 'replace'
        ? { text: change.text, images: item.images, kind: item.kind }
        : merged
          ? { ...merged, images: all.flatMap((row) => row.images) }
          : undefined;
    let installed: SdkQueueState | undefined;
    let admitting = true;
    try {
      try {
        editor.commit(identities, replacement, () => {
          if (!admitting || installed) throw new QueueStaleError();
          assertUnexposed();
          installed = this.install(before, next);
          for (const { message } of selected) this.excluded.add(message);
        });
      } finally {
        admitting = false;
      }
      if (!installed) throw new QueueStaleError();
    } catch (error) {
      if (installed) {
        let restored = false;
        try {
          editor.assertAccepted(identities);
          this.assertLive();
          restored = this.storage.replace(installed, before);
        } catch {
          // An uncertain commit or lost continuity keeps the exact old objects excluded.
        }
        for (const { message } of selected) {
          if (restored) this.excluded.delete(message);
          else this.release(message);
        }
      }
      throw error;
    }
    for (const { message } of selected) this.release(message);
    return true;
  }

  private view() {
    const before = this.storage.read();
    if (!before) return;
    if (!this.last || !sameSdkQueue(before, this.last)) {
      this.last = before;
      this.revision++;
    }
    const rows: Record<QueueKey, Row[]> = { steering: [], followUp: [] };
    const entries: TrackedQueueEntry[] = [];
    let threadRef: StableQueueTarget['threadRef'] | undefined;
    let unverified = false;
    const seen = new Set<AgentMessage>();
    const trackedRows = { steering: [] as (string | null)[], followUp: [] as (string | null)[] };
    for (const key of keys) {
      const { messages, texts } = before;
      if (messages[key].length !== texts[key].length) return;
      const kind = key === 'steering' ? 'steer' : 'followUp';
      for (const [index, message] of messages[key].entries()) {
        const text = texts[key][index];
        if (seen.has(message) || message?.role !== 'user' || !Array.isArray(message.content)) return;
        const [first, ...images] = message.content;
        if (first?.type !== 'text' || first.text !== text || !images.every((part) => part.type === 'image')) return;
        seen.add(message);
        const binding = this.bindingOf(message);
        rows[key].push({
          message,
          kind,
          text,
          images: images.map(({ data, mimeType }) => ({ data, mimeType })),
          binding,
        });
        const id = binding?.accepted && !binding.signal.aborted && binding.identity;
        if (binding && !id) unverified = true;
        trackedRows[key].push(id ? id.queueEntryId : null);
        if (!id) continue;
        if (
          threadRef &&
          (threadRef.threadId !== id.threadRef.threadId || threadRef.instanceId !== id.threadRef.instanceId)
        )
          return;
        threadRef = id.threadRef;
        entries.push({ kind, text, queueEntryId: id.queueEntryId, requestId: id.requestId, attemptId: id.attemptId });
      }
    }
    const result =
      !unverified && threadRef
        ? TrackedQueueSnapshotSchema.safeParse({ threadRef, revision: this.revision, entries })
        : undefined;
    const metadata = result?.success ? { tracked: result.data, trackedRows } : undefined;
    return { before, rows, metadata };
  }

  private install(before: SdkQueueState, next: Record<QueueKey, Row[]>): SdkQueueState {
    this.assertLive();
    const after = {
      messages: {
        steering: next.steering.map((row) => row.message),
        followUp: next.followUp.map((row) => row.message),
      },
      texts: { steering: next.steering.map((row) => row.text), followUp: next.followUp.map((row) => row.text) },
    };
    if (!this.storage.replace(before, after)) throw new QueueStaleError();
    return after;
  }
}
