import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { ApiClient, voiceRoutingRead, voiceRoutingSelect, unwrap } from '@pi-kit/api';
import {
  VoiceWorkRouting,
  sameVoiceRef,
  type VoiceWorkActivity,
  type VoiceWorkCandidate,
  type VoiceWorkRef,
} from '@pi-kit/chat/feature-voice';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import {
  FindChatsReplySchema,
  ListInstancesReplySchema,
  ListWorkingChatsReplySchema,
  SetCurrentChatReplySchema,
  type VoiceChatRef,
  VoiceRoutingReadSchema,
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

@Injectable()
export class DesktopVoiceWorkRouting extends VoiceWorkRouting {
  private readonly api = inject(ApiClient);
  private readonly surface = inject(VoiceDesktopSurface);
  private readonly voice = inject(VoiceConversationStore);
  private readonly shell = inject(VoiceShell);
  private readonly selected = computed(() => this.voice.savedView()?.ref, {
    equal: (before, after) => before === after || (!!after && sameVoiceRef(before, after)),
  });
  private readonly state = signal<{ ref: VoiceChatRef; work: VoiceWorkActivity } | undefined>(undefined);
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
    inject(DestroyRef).onDestroy(() => {
      this.lifetime.abort();
      this.request?.abort();
    });
  }

  override activity(ref: VoiceChatRef): VoiceWorkActivity {
    const state = this.state();
    const work = state && sameVoiceRef(state.ref, ref) ? state.work : { ...emptyActivity, access: 'loading' as const };
    return { ...work, canSetTarget: this.canSelect(ref) };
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
    const [instances, visible, inactive] = await Promise.all([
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
