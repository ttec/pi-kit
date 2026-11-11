import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import {
  ApiClient,
  historyRead,
  unwrap,
  voiceLiveCaptionHistory,
  voiceLiveCaptions,
  voiceLiveEnd,
  voiceLiveHeartbeat,
  voiceLiveStart,
  voiceLiveStatus,
  voiceLiveSurface,
  voiceLiveText,
} from '@pi-kit/api';
import {
  BrowserVoiceAudio,
  VoiceConversationAudio,
  VoiceConversationControl,
  VoiceConversationHistory,
  createDesktopVoiceAudioConnector,
  type BrowserVoiceAudioState,
  type VoiceConversationObservation,
  type VoiceHistoryContinuation,
} from '@pi-kit/chat/data';
import {
  GetChatHistoryReplySchema,
  type HistoryPage,
  type HistorySelection,
  VoiceEndSessionReplySchema,
  VoiceLiveStatusSchema,
  VoiceStartSessionReplySchema,
  VoiceSubmitTextReplySchema,
  VoiceSurfaceOpenedSchema,
  VoiceCaptionHistorySchema,
  VoiceCaptionStreamEventSchema,
  type SessionRef,
  type VoiceChatRef,
  type VoiceSurfaceCapturePort,
} from '@pi-kit/protocol';
import { VoiceShellCatalog } from './voice-shell-catalog';

@Injectable({ providedIn: 'root' })
export class VoiceDesktopSurface {
  private readonly api = inject(ApiClient);
  private readonly lifetime = new AbortController();
  private opening?: Promise<{ surfaceId: string; handle: string }>;
  private current?: { surfaceId: string; handle: string; expiresAt: number; idleMs: number };

  constructor() {
    inject(DestroyRef).onDestroy(() => this.lifetime.abort());
  }

  async open(signal: AbortSignal): Promise<{ surfaceId: string; handle: string }> {
    signal.throwIfAborted();
    if (!window.piKit) throw new Error('Local desktop voice is unavailable.');
    if (this.current && this.current.expiresAt > Date.now()) return this.current;
    this.opening ??= (async () => {
      const sentAt = Date.now();
      const opened = VoiceSurfaceOpenedSchema.parse(
        await unwrap(
          voiceLiveSurface({
            client: this.api.client,
            body: {},
            signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5000)]),
          }),
        ),
      );
      this.lifetime.signal.throwIfAborted();
      return (this.current = { ...opened, idleMs: Math.max(0, opened.expiresAt - Date.now() - (Date.now() - sentAt)) });
    })().finally(() => (this.opening = undefined));
    const surface = await this.opening;
    signal.throwIfAborted();
    return surface;
  }

  handle(): string {
    this.lifetime.signal.throwIfAborted();
    if (!this.current) throw new Error('Voice surface is unavailable.');
    return this.current.handle;
  }

  renew(handle: string, sentAt: number): void {
    if (this.current?.handle === handle)
      this.current.expiresAt = Math.max(this.current.expiresAt, sentAt + this.current.idleMs);
  }
}

@Injectable({ providedIn: 'root' })
export class VoiceWorkTargetObservation {
  readonly current = signal<{ session: SessionRef; revision: string } | undefined>(undefined);
}

@Injectable()
export class DesktopVoiceConversationControl extends VoiceConversationControl {
  private readonly api = inject(ApiClient);
  private readonly surface = inject(VoiceDesktopSurface);
  private readonly workTarget = inject(VoiceWorkTargetObservation);

  override async start(params: Parameters<VoiceConversationControl['start']>[0], signal: AbortSignal) {
    const { handle, surfaceId } = await this.surface.open(signal);
    const sentAt = Date.now();
    const call = {
      v: 1 as const,
      callId: crypto.randomUUID(),
      op: 'startSession' as const,
      params: { ...params, surfaceId },
    };
    const reply = VoiceStartSessionReplySchema.parse(
      await unwrap(voiceLiveStart({ client: this.api.client, body: { handle, call }, signal })),
    );
    if (reply.callId !== call.callId) throw new Error('Unexpected voice start reply.');
    this.surface.renew(handle, sentAt);
    return reply;
  }

  override async status(voiceChatRef: VoiceChatRef, signal: AbortSignal) {
    const handle = this.surface.handle();
    const sentAt = Date.now();
    const reply = VoiceLiveStatusSchema.parse(
      await unwrap(voiceLiveStatus({ client: this.api.client, body: { handle, voiceChatRef }, signal })),
    );
    this.surface.renew(handle, sentAt);
    return reply.status;
  }

  override async end(session: SessionRef, params: Parameters<VoiceConversationControl['end']>[1], signal: AbortSignal) {
    const handle = this.surface.handle();
    const sentAt = Date.now();
    const call = { v: 1 as const, callId: crypto.randomUUID(), op: 'endSession' as const, params };
    const reply = VoiceEndSessionReplySchema.parse(
      await unwrap(voiceLiveEnd({ client: this.api.client, body: { handle, session, call }, signal })),
    );
    if (reply.callId !== call.callId) throw new Error('Unexpected voice end reply.');
    this.surface.renew(handle, sentAt);
    return reply;
  }

  override async heartbeat(session: SessionRef, seq: number, signal: AbortSignal) {
    const handle = this.surface.handle();
    const sentAt = Date.now();
    const event = {
      v: 1 as const,
      eventId: crypto.randomUUID(),
      type: 'heartbeat' as const,
      session,
      seq,
      payload: {},
    };
    const reply = VoiceLiveStatusSchema.parse(
      await unwrap(voiceLiveHeartbeat({ client: this.api.client, body: { handle, event }, signal })),
    );
    signal.throwIfAborted();
    this.surface.renew(handle, sentAt);
    if (reply.workTargetRevision) this.workTarget.current.set({ session, revision: reply.workTargetRevision });
    return reply.status;
  }

  override async submit(
    session: SessionRef,
    params: Parameters<VoiceConversationControl['submit']>[1],
    signal: AbortSignal,
  ) {
    const handle = this.surface.handle();
    const sentAt = Date.now();
    const call = { v: 1 as const, callId: crypto.randomUUID(), op: 'submitText' as const, params };
    const reply = VoiceSubmitTextReplySchema.parse(
      await unwrap(voiceLiveText({ client: this.api.client, body: { handle, session, call }, signal })),
    );
    if (reply.callId !== call.callId) throw new Error('Unexpected voice text reply.');
    this.surface.renew(handle, sentAt);
    return reply;
  }

  override observe(
    session: SessionRef,
    receive: (event: VoiceConversationObservation) => void,
    baseline?: HistoryPage,
  ): () => void {
    const controller = new AbortController();
    let tail = baseline?.items.at(-1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let captionTimer: ReturnType<typeof setTimeout> | undefined;
    let afterSeq = 0;
    const captions = async () => {
      try {
        const { stream } = await voiceLiveCaptions({
          client: this.api.client,
          body: { handle: this.surface.handle(), session, afterSeq },
          signal: controller.signal,
          sseMaxRetryAttempts: 1,
        });
        for await (const value of stream) {
          controller.signal.throwIfAborted();
          const event = VoiceCaptionStreamEventSchema.parse(value);
          if (
            event.session.sessionId !== session.sessionId ||
            event.session.generation !== session.generation ||
            event.session.voiceChatRef.instanceId !== session.voiceChatRef.instanceId ||
            event.session.voiceChatRef.voiceChatId !== session.voiceChatRef.voiceChatId ||
            event.seq <= afterSeq
          )
            continue;
          afterSeq = event.seq;
          const { presentation, ...payload } = event.payload;
          receive({
            type: event.type,
            session: event.session,
            seq: event.seq,
            payload: { ...payload, ...presentation },
          });
        }
      } catch {
        // Confirmed history and session ownership are refreshed independently of captions.
      } finally {
        if (!controller.signal.aborted) captionTimer = setTimeout(() => void captions(), 400);
      }
    };
    const poll = async () => {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]);
        const page = await readHistory(this.api, session.voiceChatRef, { kind: 'latest', count: 1 }, signal);
        signal.throwIfAborted();
        const next = page.items.at(-1);
        if (JSON.stringify(next) !== JSON.stringify(tail)) {
          const transcriptAdded = next?.id !== tail?.id && next?.type === 'message';
          tail = next;
          receive({ type: 'historyChanged', session, transcriptAdded });
        }
      } catch {
        // A later poll retries the confirmed read. Heartbeats own session liveness.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2500);
      }
    };
    void poll();
    void captions();
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(captionTimer);
    };
  }
}

@Injectable()
export class DesktopVoiceConversationAudio extends VoiceConversationAudio {
  private readonly api = inject(ApiClient);
  private readonly surface = inject(VoiceDesktopSurface);

  override create(capturePort: VoiceSurfaceCapturePort, state: (state: BrowserVoiceAudioState) => void) {
    const bridge = window.piKit;
    if (!bridge) throw new Error('Local desktop audio is unavailable.');
    return new BrowserVoiceAudio({
      capturePort,
      state,
      connect: createDesktopVoiceAudioConnector({
        client: this.api.client,
        surfaceHandle: this.surface.handle(),
        backendUrl: () => bridge.getBackendUrl(),
      }),
    });
  }
}

@Injectable()
export class DesktopVoiceConversationHistory extends VoiceConversationHistory {
  private readonly api = inject(ApiClient);
  private readonly catalog = inject(VoiceShellCatalog);
  private readonly surface = inject(VoiceDesktopSurface);

  override async read(ref: VoiceChatRef, signal: AbortSignal, older?: VoiceHistoryContinuation) {
    const selection: HistorySelection = older?.before
      ? { kind: 'backward', before: older.before }
      : { kind: 'backward' };
    const history = await readHistory(this.api, ref, selection, signal, older?.cursor);
    const ids = history.items
      .filter(
        ({ id, type, role }) => type === 'message' && role !== 'system' && id.startsWith(`${ref.voiceChatId}:voice:`),
      )
      .map(({ id }) => id);
    const captionPresentation = ids.length ? await this.captionPresentation(ref, ids, signal) : undefined;
    return { history, captionPresentation, policy: this.catalog.details(ref)?.nextSessionPolicy };
  }

  private async captionPresentation(ref: VoiceChatRef, messageIds: string[], signal: AbortSignal) {
    try {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
      const { handle } = await this.surface.open(bounded);
      return VoiceCaptionHistorySchema.parse(
        await unwrap(
          voiceLiveCaptionHistory({
            client: this.api.client,
            body: { handle, voiceChatRef: ref, messageIds },
            signal: bounded,
          }),
        ),
      ).items;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  }
}

async function readHistory(
  api: ApiClient,
  ref: VoiceChatRef,
  selection: HistorySelection,
  signal: AbortSignal,
  cursor?: string,
): Promise<HistoryPage> {
  const callId = crypto.randomUUID();
  const reply = GetChatHistoryReplySchema.parse(
    await unwrap(
      historyRead({
        client: api.client,
        body: {
          v: 1,
          callId,
          op: 'getChatHistory',
          params: { chatRef: { ...ref, type: 'voice' }, selection, cursor },
        },
        signal,
      }),
    ),
  );
  if (!reply.ok || reply.callId !== callId) throw new Error('Saved voice history is unavailable.');
  const { chatRef } = reply.result;
  if (chatRef.type !== 'voice' || chatRef.instanceId !== ref.instanceId || chatRef.voiceChatId !== ref.voiceChatId)
    throw new Error('Unexpected saved voice history.');
  return reply.result;
}
