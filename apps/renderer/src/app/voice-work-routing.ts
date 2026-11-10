import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  ApiClient,
  BackendService,
  voiceRoutingCreate,
  voiceRoutingRead,
  voiceRoutingSelect,
  unwrap,
} from '@pi-kit/api';
import {
  VoiceWorkRouting,
  sameVoiceRef,
  type VoiceWorkActivity,
  type VoiceWorkCandidate,
  type VoiceWorkCreation,
  type VoiceWorkReceipt,
  type VoiceWorkRef,
} from '@pi-kit/chat/feature-voice';
import { VoiceConversationStore, readWorkDeliveryCapability } from '@pi-kit/chat/data';
import {
  CreateWorkChatReplySchema,
  FindChatsReplySchema,
  GetDeliveryStatusReplySchema,
  ListInstancesReplySchema,
  ListWorkingChatsReplySchema,
  SendChatMessageReplySchema,
  SetCurrentChatReplySchema,
  type VoiceChatRef,
  VoiceRoutingReadSchema,
  VoiceWorkDeliverySavedStatusSchema,
  VoiceWorkDeliverySendSchema,
} from '@pi-kit/protocol';
import type { z } from 'zod';
import { VoiceDesktopSurface } from './voice-conversation-adapters';
import { VoiceShell } from './voice-shell';

const emptyActivity = {
  target: { status: 'none' },
  candidates: [],
  assignments: [],
  receipts: [],
  canDelegate: false,
} as const;

type ReadCall = z.input<typeof VoiceRoutingReadSchema>['call'];
type VoiceHandoff = {
  source: VoiceChatRef;
  requestId: string;
  threadRef: Pick<VoiceWorkRef, 'instanceId' | 'threadId'>;
  receipt?: VoiceWorkReceipt;
};

@Injectable()
export class DesktopVoiceWorkRouting extends VoiceWorkRouting {
  private readonly api = inject(ApiClient);
  private readonly backend = inject(BackendService);
  private readonly surface = inject(VoiceDesktopSurface);
  private readonly voice = inject(VoiceConversationStore);
  private readonly shell = inject(VoiceShell);
  private readonly selected = computed(() => this.voice.savedView()?.ref, {
    equal: (before, after) => before === after || (!!after && sameVoiceRef(before, after)),
  });
  private readonly state = signal<{ ref: VoiceChatRef; work: VoiceWorkActivity } | undefined>(undefined);
  private readonly handoffs = signal<VoiceHandoff[]>([]);
  private readonly creations = signal(new Map<string, { requestId: string; view: VoiceWorkCreation }>());
  private request?: AbortController;
  private readonly lifetime = new AbortController();

  constructor() {
    super();
    effect(() => {
      const ref = this.selected();
      untracked(() => {
        if (ref) this.refresh(ref);
        else this.request?.abort();
      });
    });
    effect(() => {
      const view = this.voice.savedView();
      const state = this.state();
      const request = this.request;
      if (!view || !request || !state?.work.canDelegate || !sameVoiceRef(state.ref, view.ref)) return;
      untracked(() => {
        const signal = AbortSignal.any([this.lifetime.signal, request.signal, AbortSignal.timeout(10_000)]);
        const rows = (view.history?.items ?? [])
          .flatMap(({ handoff }) =>
            handoff ? [{ source: view.ref, requestId: handoff.requestId, threadRef: handoff.threadRef }] : [],
          )
          .reverse()
          .slice(0, 10);
        this.handoffs.update((entries) => {
          const current = entries.filter((entry) => sameVoiceRef(entry.source, view.ref));
          return [
            ...current,
            ...rows.filter((row) => !current.some((entry) => entry.requestId === row.requestId)),
            ...entries.filter((entry) => !sameVoiceRef(entry.source, view.ref)),
          ].slice(0, 20);
        });
        for (const handoff of this.handoffs()
          .filter(
            ({ source, receipt }) =>
              sameVoiceRef(source, view.ref) && (!receipt || ['unknown', 'queued'].includes(receipt.delivery.status)),
          )
          .slice(0, 10))
          void this.observeHandoff(handoff, signal).catch(() => false);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.lifetime.abort();
      this.request?.abort();
    });
  }

  override activity(ref: VoiceChatRef): VoiceWorkActivity {
    const state = this.state();
    const work = state && sameVoiceRef(state.ref, ref) ? state.work : { ...emptyActivity, access: 'loading' as const };
    return {
      ...work,
      canSetTarget: this.canSelect(ref),
      canDelegate: !!work.canDelegate && this.canSelect(ref),
      creation: this.creations().get(`${ref.instanceId}/${ref.voiceChatId}`)?.view,
      receipts: this.handoffs()
        .filter(
          ({ source, threadRef }) =>
            sameVoiceRef(source, ref) &&
            work.candidates.some(
              ({ chatRef }) => chatRef.instanceId === threadRef.instanceId && chatRef.threadId === threadRef.threadId,
            ),
        )
        .flatMap(({ receipt }) => (receipt ? [receipt] : [])),
    };
  }

  override refresh(ref: VoiceChatRef): void {
    this.request?.abort();
    const request = (this.request = new AbortController());
    const signal = AbortSignal.any([this.lifetime.signal, request.signal, AbortSignal.timeout(20_000)]);
    this.state.set({ ref, work: { ...emptyActivity, access: 'loading' } });
    void this.load(ref, signal)
      .then((work) => {
        signal.throwIfAborted();
        this.state.set({ ref, work });
      })
      .catch(() => {
        if (this.request === request && !request.signal.aborted && !this.lifetime.signal.aborted)
          this.state.set({ ref, work: { ...emptyActivity, access: 'unavailable' } });
      });
  }

  override async setPersistentTarget(ref: VoiceChatRef, target: VoiceWorkRef) {
    const session = this.voice.active()?.session;
    if (!session || !this.canSelect(ref)) return 'revoked' as const;
    const callId = crypto.randomUUID();
    try {
      const reply = SetCurrentChatReplySchema.parse(
        await unwrap(
          voiceRoutingSelect({
            client: this.api.client,
            body: {
              handle: this.surface.handle(),
              session,
              call: {
                v: 1,
                op: 'setCurrentChat',
                callId,
                params: { threadRef: { instanceId: target.instanceId, threadId: target.threadId } },
              },
            },
            signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]),
          }),
        ),
      );
      if (reply.callId !== callId) return 'unknown' as const;
      if (!reply.ok) return reply.error.code === 'ACCESS_DENIED' ? ('revoked' as const) : ('unavailable' as const);
      if (
        reply.result.threadRef.instanceId !== target.instanceId ||
        reply.result.threadRef.threadId !== target.threadId
      )
        return 'unknown' as const;
      if (sameVoiceRef(this.voice.savedView()?.ref, ref)) this.refresh(ref);
      return 'confirmed' as const;
    } catch {
      return 'unknown' as const;
    }
  }

  override openWork(ref: VoiceWorkRef): void {
    void this.shell.openWork(ref);
  }

  override async createWork(source: VoiceChatRef, requestedTitle: string): Promise<void> {
    if (!sameVoiceRef(this.voice.savedView()?.ref, source) || this.activity(source).access !== 'ready') return;
    const key = `${source.instanceId}/${source.voiceChatId}`;
    const previous = this.creations().get(key);
    if (previous?.view.status === 'pending') return;
    const pending = previous?.view.status === 'unknown';
    const requestId = pending ? previous.requestId : crypto.randomUUID();
    const title = pending ? previous.view.title : requestedTitle.trim();
    const record = (view: VoiceWorkCreation) =>
      this.creations.update((entries) => new Map(entries).set(key, { requestId, view }));
    record({ status: 'pending', title });
    const callId = crypto.randomUUID();
    try {
      const response = await voiceRoutingCreate({
        client: this.api.client,
        body: { source, callId, params: { requestId, ...(title ? { title } : {}) } },
        signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15_000)]),
      });
      const status = response.response?.status;
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        record({ status: 'unavailable', title });
        return;
      }
      if (response.error !== undefined || !response.response?.ok) throw new Error('Work chat creation is unverified.');
      const reply = CreateWorkChatReplySchema.parse(response.data);
      if (reply.callId !== callId || (reply.ok && reply.result.threadRef.instanceId !== source.instanceId))
        throw new Error('Unexpected work chat creation reply.');
      if (reply.ok) {
        record({ status: 'created', title, target: { type: 'work', ...reply.result.threadRef } });
        if (sameVoiceRef(this.voice.savedView()?.ref, source)) this.refresh(source);
      } else {
        const uncertain = reply.error.code === 'STORAGE_FAILED' || reply.error.code === 'INSTANCE_UNAVAILABLE';
        record({ status: uncertain ? 'unknown' : 'unavailable', title });
      }
    } catch {
      // An uncertain create is repeated only after an explicit click, with the same ID and details.
      record({ status: 'unknown', title });
    }
  }

  override async sendWork(ref: VoiceChatRef, target: VoiceWorkRef, text: string) {
    const session = this.voice.active()?.session;
    if (!session || !this.activity(ref).canDelegate) return 'unavailable' as const;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)]);
    if (
      !(await this.canHandoff(ref, signal)) ||
      !this.canSelect(ref) ||
      this.voice.active()?.session !== session ||
      !sameVoiceRef(this.voice.savedView()?.ref, ref)
    )
      return 'unavailable' as const;
    let handle: string;
    try {
      handle = this.surface.handle();
    } catch {
      return 'unavailable' as const;
    }
    const requestId = crypto.randomUUID();
    const callId = crypto.randomUUID();
    const threadRef = { instanceId: target.instanceId, threadId: target.threadId };
    const body = VoiceWorkDeliverySendSchema.safeParse({
      handle,
      session,
      call: { v: 1, op: 'sendChatMessage', callId, params: { requestId, target: threadRef, text, delivery: 'steer' } },
    });
    if (!body.success) return 'unavailable' as const;
    const handoff = { source: ref, requestId, threadRef };
    this.handoffs.update((entries) => [handoff, ...entries].slice(0, 20));
    try {
      const reply = SendChatMessageReplySchema.parse(
        await this.postHandoff('send', body.data, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)])),
      );
      if (reply.ok && reply.callId === callId && this.recordReceipt(handoff, reply.result)) return 'recorded' as const;
    } catch {
      // The request may already be durable. Follow the original status only.
    }
    const observed = await this.observeHandoff(
      handoff,
      AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)]),
    ).catch(() => false);
    return observed ? ('recorded' as const) : ('unknown' as const);
  }

  private async canHandoff(ref: VoiceChatRef, signal: AbortSignal): Promise<boolean> {
    const capability = await readWorkDeliveryCapability(this.backend, ref.instanceId, signal);
    return capability !== 'legacy' && capability?.state === 'ready' && capability.operations.includes('voice');
  }

  private async postHandoff(action: 'send' | 'saved-status', body: unknown, signal: AbortSignal): Promise<unknown> {
    const response = await this.backend.fetch(`/api/voice-work-delivery/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new Error('Work handoff is unavailable.');
    return response.json();
  }

  private async observeHandoff(handoff: VoiceHandoff, signal: AbortSignal): Promise<boolean> {
    const { source, requestId, threadRef } = handoff;
    const callId = crypto.randomUUID();
    const body = VoiceWorkDeliverySavedStatusSchema.parse({
      source,
      call: { v: 1, op: 'getDeliveryStatus', callId, params: { requestId, threadRef } },
    });
    const reply = GetDeliveryStatusReplySchema.parse(await this.postHandoff('saved-status', body, signal));
    signal.throwIfAborted();
    return (
      reply.ok && reply.callId === callId && reply.result.found && this.recordReceipt(handoff, reply.result.delivery)
    );
  }

  private recordReceipt(handoff: VoiceHandoff, delivery: VoiceWorkReceipt['delivery']): boolean {
    if (
      delivery.requestId !== handoff.requestId ||
      delivery.threadRef.instanceId !== handoff.threadRef.instanceId ||
      delivery.threadRef.threadId !== handoff.threadRef.threadId
    )
      return false;
    this.handoffs.update((entries) =>
      entries.map((entry) =>
        entry.requestId === handoff.requestId &&
        (entry.receipt?.delivery.deliveryRevision ?? -1) <= delivery.deliveryRevision
          ? { ...entry, receipt: { delivery } }
          : entry,
      ),
    );
    return true;
  }

  private canSelect(ref: VoiceChatRef): boolean {
    return this.voice.phase() === 'connected' && sameVoiceRef(this.voice.active()?.session.voiceChatRef, ref);
  }

  private async read<Reply extends { callId: string }>(
    source: VoiceChatRef,
    op: ReadCall['op'],
    params: Record<string, unknown>,
    schema: z.ZodType<Reply>,
    signal: AbortSignal,
  ): Promise<Reply> {
    const callId = crypto.randomUUID();
    const reply = schema.parse(
      await unwrap(
        voiceRoutingRead({
          client: this.api.client,
          body: VoiceRoutingReadSchema.parse({ source, call: { v: 1, callId, op, params } }),
          signal,
        }),
      ),
    );
    if (reply.callId !== callId) throw new Error('Unexpected voice routing reply.');
    return reply;
  }

  private async load(source: VoiceChatRef, signal: AbortSignal): Promise<VoiceWorkActivity> {
    const [instances, visible, inactive, canDelegate] = await Promise.all([
      this.pages((cursor) => this.read(source, 'listInstances', { cursor }, ListInstancesReplySchema, signal)),
      this.pages((cursor) =>
        this.read(
          source,
          'listWorkingChats',
          { filter: 'visible', sourceVoiceChatRef: source, cursor },
          ListWorkingChatsReplySchema,
          signal,
        ),
      ),
      this.pages((cursor) =>
        this.read(
          source,
          'listWorkingChats',
          { filter: 'inactive', sourceVoiceChatRef: source, cursor },
          ListWorkingChatsReplySchema,
          signal,
        ),
      ),
      this.canHandoff(source, signal),
    ]);
    if (!instances.ok) return { ...emptyActivity, access: 'unavailable' };
    const candidates: VoiceWorkCandidate[] = [];
    for (const { instanceId } of instances.items) {
      signal.throwIfAborted();
      try {
        const page = await this.pages((cursor) =>
          this.read(
            source,
            'findChats',
            { instanceId, scope: 'allProjects', type: 'work', cursor },
            FindChatsReplySchema,
            signal,
          ),
        );
        if (!page.ok && instanceId === source.instanceId) return { ...emptyActivity, access: 'unavailable' };
        if (page.ok) {
          for (const item of page.items) {
            if (item.chatRef.type === 'work' && item.chatRef.instanceId === instanceId && item.status.type === 'work')
              candidates.push({ ...item, chatRef: item.chatRef, status: item.status });
          }
        }
      } catch (error) {
        if (instanceId === source.instanceId) throw error;
      }
    }
    if (!visible.ok && !['NOT_FOUND', 'ACCESS_DENIED', 'INSTANCE_UNAVAILABLE'].includes(visible.code))
      return { ...emptyActivity, access: 'unavailable' };
    const current = visible.ok ? visible.items.find((item) => item.isCurrent) : undefined;
    return {
      ...emptyActivity,
      access: 'ready',
      target: current ? { status: 'ready', chat: current.chat } : { status: visible.ok ? 'none' : 'revoked' },
      candidates,
      canDelegate,
      assignments: visible.ok ? visible.items : [],
      inactiveAssignments: inactive.ok ? inactive.items : [],
    };
  }

  private async pages<Item>(
    read: (
      cursor?: string,
    ) => Promise<{ ok: true; result: { items: Item[]; nextCursor?: string } } | { ok: false; error: { code: string } }>,
  ): Promise<{ ok: true; items: Item[] } | { ok: false; code: string }> {
    const items: Item[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const reply = await read(cursor);
      if (!reply.ok) return { ok: false, code: reply.error.code };
      items.push(...reply.result.items);
      cursor = reply.result.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('The voice routing cursor repeated.');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { ok: true, items };
  }
}
