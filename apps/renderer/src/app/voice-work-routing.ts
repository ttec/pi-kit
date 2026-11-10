import { Language } from '@pi-kit/i18n';
import { ThreadsStore } from '@pi-kit/threads/api';
import { summaryLine, threadLabel } from '@pi-kit/threads/util';
import { EnvironmentsStore } from '@pi-kit/data-access';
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
  type VoiceProposalDecision,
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
  type SessionRef,
  type VoiceChatRef,
  VoiceRoutingReadSchema,
  VoiceWorkDeliverySavedStatusSchema,
  VoiceWorkDeliverySendSchema,
  VoiceWorkProposalDecisionReplySchema,
  VoiceWorkProposalDecisionSchema,
  VoiceWorkProposalReplySchema,
  VoiceWorkProposalRequestSchema,
  type VoiceWorkProposal,
} from '@pi-kit/protocol';
import type { z } from 'zod';
import { VoiceDesktopSurface, VoiceWorkTargetObservation } from './voice-conversation-adapters';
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
type WorkCatalog = VoiceWorkActivity & { canPollProposal?: boolean };

@Injectable()
export class DesktopVoiceWorkRouting extends VoiceWorkRouting {
  private readonly threads = inject(ThreadsStore);
  private readonly environments = inject(EnvironmentsStore);
  private readonly language = inject(Language);
  private readonly api = inject(ApiClient);
  private readonly backend = inject(BackendService);
  private readonly surface = inject(VoiceDesktopSurface);
  private readonly voice = inject(VoiceConversationStore);
  private readonly shell = inject(VoiceShell);
  private readonly workTarget = inject(VoiceWorkTargetObservation);
  private readonly selected = computed(() => this.voice.savedView()?.ref, {
    equal: (before, after) => before === after || (!!after && sameVoiceRef(before, after)),
  });
  private readonly selectedTargetObservation = computed(
    () => {
      const observation = this.workTarget.current();
      const session = this.voice.active()?.session;
      if (
        !observation ||
        !session ||
        observation.session.sessionId !== session.sessionId ||
        observation.session.generation !== session.generation ||
        !sameVoiceRef(observation.session.voiceChatRef, session.voiceChatRef) ||
        !sameVoiceRef(this.selected(), session.voiceChatRef)
      )
        return undefined;
      return { session, revision: observation.revision };
    },
    { equal: (before, after) => before?.session === after?.session && before?.revision === after?.revision },
  );
  private readonly state = signal<{ ref: VoiceChatRef; work: WorkCatalog } | undefined>(undefined);
  private readonly handoffs = signal<VoiceHandoff[]>([]);
  private readonly creations = signal(new Map<string, { requestId: string; view: VoiceWorkCreation }>());
  private readonly proposal = signal<{ session: SessionRef; value: VoiceWorkProposal } | undefined>(undefined);
  private readonly decision = signal<
    { session: SessionRef; requestId: string; status: VoiceProposalDecision } | undefined
  >(undefined);
  private readonly decidedProposals = new Set<string>();
  private request?: AbortController;
  private readonly lifetime = new AbortController();

  override preview({ chatRef: ref, projectRef }: VoiceWorkCandidate): { title: string; text: string } | undefined {
    if (ref.instanceId !== this.environments.ownerId()) return undefined;
    const thread = this.threads
      .threads()
      .find((row) => row.instanceId === ref.instanceId && row.id === ref.threadId && row.cwd === projectRef.cwd);
    if (!thread) return undefined;
    const summary = summaryLine(this.language.t, thread);
    return {
      title: threadLabel(this.language.t, thread),
      text: summary.kind === 'question' ? summary.question : summary.text,
    };
  }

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
      const observation = this.selectedTargetObservation();
      if (!observation) return;
      untracked(() => {
        void this.refresh(observation.session.voiceChatRef, () => this.selectedTargetObservation() === observation);
      });
    });
    effect((onCleanup) => {
      const session = this.voice.active()?.session;
      const catalog = this.state();
      const view = this.selected();
      if (
        !session ||
        !catalog?.work.canPollProposal ||
        !view ||
        !sameVoiceRef(catalog.ref, view) ||
        !this.canSelect(view)
      )
        return;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      onCleanup(() => {
        controller.abort();
        clearTimeout(timer);
        this.proposal.set(undefined);
      });
      const poll = async (): Promise<void> => {
        let proposal: VoiceWorkProposal | null = null;
        try {
          const body = VoiceWorkProposalRequestSchema.parse({ handle: this.surface.handle(), session });
          const signal = AbortSignal.any([controller.signal, this.lifetime.signal, AbortSignal.timeout(3_000)]);
          const reply = VoiceWorkProposalReplySchema.parse(await this.postHandoff('proposal', body, signal));
          signal.throwIfAborted();
          proposal = reply.proposal;
        } catch {
          // Hide offers whose validity cannot be established.
        }
        if (controller.signal.aborted || this.lifetime.signal.aborted || this.voice.active()?.session !== session)
          return;
        this.proposal.set(
          proposal && Date.parse(proposal.expiresAt) > Date.now() && !this.decidedProposals.has(proposal.requestId)
            ? { session, value: proposal }
            : undefined,
        );
        timer = setTimeout(() => void poll(), 2_000);
      };
      void poll();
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
    const session = this.canSelect(ref) ? this.voice.active()?.session : undefined;
    const offer = this.proposal();
    const proposal = offer && offer.session === session ? offer.value : undefined;
    const decision = this.decision();
    const proposalDecision =
      decision &&
      decision.session === session &&
      (decision.status === 'pending' || !proposal || proposal.requestId === decision.requestId)
        ? decision.status
        : undefined;
    return {
      ...work,
      canSetTarget: this.canSelect(ref),
      canDelegate: !!work.canDelegate && this.canSelect(ref),
      creation: this.creations().get(`${ref.instanceId}/${ref.voiceChatId}`)?.view,
      proposal,
      proposalDecision,
      canApproveProposal:
        !!proposal &&
        work.target.status === 'ready' &&
        work.target.chat.chatRef.instanceId === proposal.target.threadRef.instanceId &&
        work.target.chat.chatRef.threadId === proposal.target.threadRef.threadId,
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

  override async refresh(ref: VoiceChatRef, observationIsCurrent?: () => boolean): Promise<boolean> {
    if (!sameVoiceRef(this.voice.savedView()?.ref, ref)) return false;
    this.request?.abort();
    const request = (this.request = new AbortController());
    const signal = AbortSignal.any([this.lifetime.signal, request.signal, AbortSignal.timeout(20_000)]);
    if (!observationIsCurrent || !sameVoiceRef(this.state()?.ref, ref))
      this.state.set({ ref, work: { ...emptyActivity, access: 'loading' } });
    try {
      const work = await this.load(ref, signal);
      signal.throwIfAborted();
      if (!sameVoiceRef(this.voice.savedView()?.ref, ref) || observationIsCurrent?.() === false) return false;
      this.state.set({ ref, work });
      return work.access === 'ready' && (work.target.status === 'ready' || work.target.status === 'none');
    } catch {
      if (
        this.request === request &&
        !request.signal.aborted &&
        !this.lifetime.signal.aborted &&
        observationIsCurrent?.() !== false
      )
        this.state.set({ ref, work: { ...emptyActivity, access: 'unavailable' } });
      return false;
    }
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
    this.rememberHandoff(handoff);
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

  override async decideProposal(ref: VoiceChatRef, requestId: string, decision: 'approve' | 'decline'): Promise<void> {
    const session = this.voice.active()?.session;
    const { proposal, canApproveProposal, proposalDecision } = this.activity(ref);
    if (
      !session ||
      !sameVoiceRef(this.selected(), ref) ||
      !proposal ||
      proposal.requestId !== requestId ||
      this.decidedProposals.has(requestId) ||
      Date.parse(proposal.expiresAt) <= Date.now() ||
      proposalDecision === 'pending' ||
      (decision === 'approve' && !canApproveProposal)
    )
      return;
    let body;
    try {
      body = VoiceWorkProposalDecisionSchema.parse({ handle: this.surface.handle(), session, requestId, decision });
    } catch {
      return;
    }
    this.decidedProposals.add(requestId);
    this.proposal.set(undefined);
    const setDecision = (status: VoiceProposalDecision) => {
      if (this.voice.active()?.session === session) this.decision.set({ session, requestId, status });
    };
    setDecision('pending');
    const handoff = { source: ref, requestId, threadRef: proposal.target.threadRef };
    if (decision === 'approve') this.rememberHandoff(handoff);
    try {
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)]);
      const reply = VoiceWorkProposalDecisionReplySchema.parse(
        await this.postHandoff('proposal-decision', body, signal),
      );
      if (decision === 'decline' && reply.decision === 'declined') return setDecision('declined');
      if (
        decision === 'approve' &&
        reply.decision === 'approved' &&
        reply.reply.ok &&
        this.recordReceipt(handoff, reply.reply.result)
      )
        return setDecision('recorded');
    } catch {
      // A decision may already have been applied. The original request can only be observed.
    }
    const observed =
      decision === 'approve' &&
      (await this.observeHandoff(handoff, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)])).catch(
        () => false,
      ));
    setDecision(observed ? 'recorded' : 'unknown');
  }

  private rememberHandoff(handoff: VoiceHandoff): void {
    this.handoffs.update((entries) => [handoff, ...entries].slice(0, 20));
  }

  private async canHandoff(ref: VoiceChatRef, signal: AbortSignal): Promise<boolean> {
    const capability = await readWorkDeliveryCapability(this.backend, ref.instanceId, signal);
    return capability !== 'legacy' && capability?.state === 'ready' && capability.operations.includes('voice');
  }

  private async postHandoff(
    action: 'send' | 'saved-status' | 'proposal' | 'proposal-decision',
    body: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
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

  private async load(source: VoiceChatRef, signal: AbortSignal): Promise<WorkCatalog> {
    const [instances, visible, inactive, capability] = await Promise.all([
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
      readWorkDeliveryCapability(this.backend, source.instanceId, signal),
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
    const operations = capability !== 'legacy' && capability?.state === 'ready' ? capability.operations : [];
    return {
      ...emptyActivity,
      access: 'ready',
      target: current ? { status: 'ready', chat: current.chat } : { status: visible.ok ? 'none' : 'revoked' },
      candidates,
      canDelegate: operations.includes('voice'),
      canPollProposal: operations.includes('voice') && operations.includes('proposal'),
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
