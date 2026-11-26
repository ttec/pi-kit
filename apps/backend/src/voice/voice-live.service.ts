import {
  Injectable,
  Inject,
  Logger,
  ServiceUnavailableException,
  ConflictException,
  ForbiddenException,
  type OnModuleInit,
  type OnModuleDestroy,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import type { Subscription } from 'rxjs';
import {
  redact,
  GetChatHistoryCallSchema,
  GetChatHistoryReplySchema,
  VoiceSessionBootstrapSchema,
  VoicePluginSessionEventSchema,
  VoiceSavePluginStateParamsSchema,
  VoiceSavePluginStateResultSchema,
  VoiceFinishSessionParamsSchema,
  VoiceStartSessionReplySchema,
  VoiceSubmitTextReplySchema,
  VoiceEndSessionReplySchema,
  VoiceLiveStartSchema,
  VoiceLiveTextSchema,
  VoiceLiveEndSchema,
  VoiceLiveHeartbeatSchema,
  VoiceLiveStatusRequestSchema,
  VoiceLiveStatusSchema,
  VoiceHostSessionEventSchema,
  VoiceProfileWorkReadCallSchema,
  VoiceProfileWorkReadReplySchema,
  VoiceProfileWorkActionResultSchema,
  VoiceMicrophoneFinalEventSchema,
  VoiceRoutingPeerCallSchema,
  VOICE_DEBUG_ROUTES,
  VoiceDebugHistorySchema,
  type VoiceDebugHistoryRequestSchema,
  type VoiceDebugPluginStep,
  type VoiceHostSessionEvent,
  type SessionRef,
  type ThreadRef,
  type HistoryPage,
  type VoiceChatRef,
  type VoicePluginConfigSnapshot,
  type VoiceProfileWorkFeedback,
  type VoiceProfileWorkContext,
  type VoiceProfileWorkAction,
  type VoiceProfileWorkActionResult,
  type VoiceProfileWorkActionTurn,
  type VoiceProfileWorkEvent,
  type VoiceProfileWorkEventsRequest,
  type VoiceProfileWorkEventsResult,
} from '@pi-kit/protocol';
import {
  VoiceSessionRepository,
  type VoicePluginAuthority,
  type VoiceSurfaceAdmission,
} from '../db/voice-session.repository';
import { VoiceHistoryRepository } from '../db/voice-history.repository';
import { VoiceInputRepository } from '../db/voice-input.repository';
import { VoiceStateRepository } from '../db/voice-state.repository';
import { VoiceConversationReceiptRepository } from '../db/voice-conversation-receipt.repository';
import { VoiceRecordConflict, sameVoiceSession } from '../db/voice-conversation-records';
import { VoiceWriteRejected } from '../db/voice-session-write-guard';
import { fixedVoiceConfigHash } from '../db/voice-session.schema';
import { PluginConfigRepository } from '../db/plugin-config.repository';
import { MetaRepository } from '../db/meta.repository';
import { SecretsService } from '../secrets/secrets.service';
import { HistoryError } from '../threads/history-errors';
import type { HistoryPrincipal } from '../peers/history-access.service';
import { ConversationRecordsService } from './conversation-records.service';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceCurrentWorkHistory } from './voice-current-work-history';
import { VoiceHistoryReaderService } from './voice-history-reader.service';
import { VoiceLivePluginRegistry, type VoiceLiveAdapter, type VoiceLiveHost } from './voice-live-plugin.service';
import { VoiceRoutingPeer } from './voice-routing-peer.service';
import { WorkRoutingService } from './work-routing.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceSurfaceService, type VoiceSurface } from './voice-surface.service';
import { VoiceWorkActions, type VoiceWorkActionResult } from './voice-work-actions.service';
import { type VoiceWorkIntent, type VoiceSendDestination } from './voice-work-intent';
import { VoiceConfirmedActions, type VoiceConfirmedActionResult } from './voice-confirmed-actions.service';
import type { AuthorizedConfirmedVoiceIntent } from './voice-confirmed-intent';
import { AguiService } from '../agui/agui.service';
import { WorkDeliveryService } from '../agui/work-delivery.service';
import { WorkDeliveryHost } from '../agui/work-delivery-host';
import type { TrackedWorkResult } from '../agui/tracked-work-result';
import { ThreadsRepository } from '../db/threads.repository';
import { RedactionService } from '../db/redaction.service';
import { VoiceCaptionFeed } from './voice-caption-feed';
import { voiceDebugRunForRequest } from './voice-debug-grant';
import {
  VoiceDebugTrace,
  projectVoiceDebugDispatch,
  projectVoiceDebugPluginStep,
  projectVoiceDebugReply,
} from './voice-debug-trace';
import {
  VoiceCaptionHistorySchema,
  type VoiceCaptionHistoryRequestSchema,
  type VoiceCaptionStreamSchema,
  type VoiceCaptionStreamEvent,
} from '@pi-kit/protocol';
import {
  VoiceWorkEventsRepository,
  type VoiceWorkEventAccess,
  type VoiceWorkEvent,
} from '../db/voice-work-events.repository';

type Start = z.infer<typeof VoiceLiveStartSchema>;
class LiveRuntimeError extends Error {
  constructor(readonly code: string) {
    super('Live runtime is unavailable.');
  }
}
const flushSchema = z.strictObject({
  checkpoint: VoiceSavePluginStateParamsSchema,
  finish: VoiceFinishSessionParamsSchema,
});
const workTurnLifetime = 30_000;
const workSpeechGapMs = 5_000;
const workSpeechBytes = 4_096;

type WorkSpeechPosition = { blockOrder: number; fragmentOrder: number };
type AcceptedWorkTurn = {
  identity: VoiceProfileWorkActionTurn;
  text: string;
  acceptedAt: number;
  expiresAt: number;
  targetRevision: string;
  previousText?: string;
  previousRequest?: Pick<AcceptedWorkTurn, 'identity' | 'text' | 'expiresAt' | 'targetRevision'>;
  speech?: WorkSpeechPosition;
  precursor?: string;
  claimed?: boolean;
  continuationClosed?: boolean;
  action?: { key: string; result: Promise<VoiceProfileWorkActionResult> };
};
type WorkClarification = {
  id: string;
  expiresAt: number;
  next?: VoiceProfileWorkActionTurn;
  project?: string;
  targetRevision?: string;
} & (
  | { field: 'text'; target: ThreadRef }
  | { field: 'thread'; text: string; propose?: true }
  | { field: 'send'; target: ThreadRef; text: string }
);
type NativeWorkDecision =
  | VoiceWorkIntent
  | AuthorizedConfirmedVoiceIntent
  | { op: 'confirm'; pendingId: string }
  | { op: 'cancel'; pendingId: string }
  | { op: 'answer'; questionId: string; answer: string }
  | {
      op: 'resolveActivation';
      target: ThreadRef;
      project: string;
      commandId: string;
      revision: string;
      activate: boolean;
    };
type TargetWorkAction = Extract<VoiceProfileWorkAction, { thread?: string }>;
type WorkFieldClarification = {
  id: string;
  expiresAt: number;
  next?: VoiceProfileWorkActionTurn;
  field: 'thread' | 'title' | 'branch';
  action: TargetWorkAction;
  source: string;
  pinned?: ThreadRef;
  remaining: number;
  targetRevision?: string;
};

interface Runtime {
  authority: VoicePluginAuthority;
  surface: VoiceSurface;
  config: VoicePluginConfigSnapshot;
  adapter?: VoiceLiveAdapter;
  expectedReadyHistorySeq?: number;
  fenced: boolean;
  ending: boolean;
  endingProducerFailed: boolean;
  flushWriteId?: string;
  checkpoint?: { writeId: string; settled: Promise<void>; release(): void };
  secrets: Set<string>;
  revoke: Set<() => void>;
  pending: Set<Promise<unknown>>;
  heartbeat?: { seq: number; eventId: string };
  hostSeq: number;
  captions: VoiceCaptionFeed;
  debug?: ReturnType<VoiceDebugTrace['begin']>;
  workActive: boolean;
  workContext: VoiceProfileWorkContext;
  nativeWorkActions: boolean;
  lastUserWorkTurn?: AcceptedWorkTurn;
  workTurn?: AcceptedWorkTurn;
  workClarification?: WorkClarification;
  workFieldClarification?: WorkFieldClarification;
  workActivation?: {
    id: string;
    target: ThreadRef;
    project: string;
    commandId: string;
    revision: string;
    expiresAt: number;
    next?: VoiceProfileWorkActionTurn;
  };
  provenWorkTargets: Map<string, { ref: ThreadRef; expiresAt: number }>;
}
interface SurfaceReservation {
  surface: VoiceSurface;
  start: Start;
  admission: VoiceSurfaceAdmission;
  predecessor?: Runtime;
  debugRun?: string;
}

export interface VoiceRuntimeLease {
  readonly session: Readonly<SessionRef>;
  readonly surfaceId: string;
  readonly principalId: string;
  assertCurrent(): void;
  onRevoke(callback: () => void): () => void;
}

export type VoiceWorkLease = Omit<VoiceRuntimeLease, 'assertCurrent'> & {
  assertCurrent(): void | Promise<void>;
};

/** Owns live runtime provenance and asynchronous lifetime; durable ownership remains in T12. */
@Injectable()
export class VoiceLiveService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VoiceLiveService.name);
  private readonly voiceDebug = new VoiceDebugTrace();
  private readonly runtimes = new Map<string, Runtime>();
  private readonly reservations = new Map<string, SurfaceReservation>();
  private readonly starts = new Map<string, Promise<unknown>>();
  private timer?: ReturnType<typeof setInterval>;
  private ready = false;
  private workResults?: Subscription;
  private workTargets?: Subscription;
  private readonly workEventCursor = new WeakMap<Runtime, number>();
  private readonly workEventInFlight = new WeakMap<Runtime, { eventId: string; sequence: number }>();

  constructor(
    private readonly sessions: VoiceSessionRepository,
    private readonly records: ConversationRecordsService,
    private readonly states: VoiceStateRepository,
    private readonly historyRecords: VoiceHistoryRepository,
    private readonly inputs: VoiceInputRepository,
    private readonly receipts: VoiceConversationReceiptRepository,
    private readonly chats: VoiceChatsService,
    private readonly projects: MetaRepository,
    private readonly plugins: VoiceLivePluginRegistry,
    private readonly configuration: VoicePluginRegistry,
    private readonly references: PluginConfigRepository,
    private readonly secrets: SecretsService,
    private readonly surfaces: VoiceSurfaceService,
    private readonly history: VoiceHistoryReaderService,
    private readonly selectedWork: VoiceCurrentWorkHistory,
    private readonly routing: WorkRoutingService,
    private readonly routingPeer: VoiceRoutingPeer,
    @Inject(VoiceWorkActions)
    private readonly workActions?: Pick<VoiceWorkActions, 'executeAuthorized' | 'pinWorkTarget'> &
      Partial<Pick<VoiceWorkActions, 'activateCreated'>>,
    private readonly agui?: AguiService,
    private readonly workDelivery?: WorkDeliveryService,
    private readonly deliveryHost?: WorkDeliveryHost,
    private readonly threads?: ThreadsRepository,
    private readonly confirmedActions?: VoiceConfirmedActions,
    private readonly redaction?: RedactionService,
    private readonly workEvents?: VoiceWorkEventsRepository,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.sessions.recover();
    await this.historyRecords.discardTerminalReservations();
    this.ready = true;
    this.workResults = this.agui?.trackedWorkResults$.subscribe((result) => {
      void this.routeWorkResult(result).catch(() => undefined);
    });
    this.workTargets = this.routing.targetChanges$?.subscribe(({ source, target }) => {
      for (const runtime of this.runtimes.values()) {
        const ref = runtime.authority.session.voiceChatRef;
        if (ref.instanceId !== source.instanceId || ref.voiceChatId !== source.voiceChatId) continue;
        void runtime.adapter
          ?.workTargetChanged?.({
            ...target,
            title: this.workDisplayText(runtime, target.title, 200),
            project: this.workDisplayText(runtime, target.project, 200),
          })
          .catch(() => undefined);
      }
    });
    this.timer = setInterval(() => {
      void this.maintain().catch(() => undefined);
    }, 250);
    this.timer.unref();
  }

  /** Give a local transport a lifetime fence after T14 has assigned ownership to this exact surface. */
  leaseLocalRuntime(request: Request, handle: string, session: SessionRef): VoiceRuntimeLease {
    this.requireReady();
    const surface = this.surfaces.resolve(request, handle);
    return this.runtimeLease(this.runtime(surface, session));
  }

  private runtimeLease(runtime: Runtime): VoiceRuntimeLease {
    const { surface } = runtime;
    const current = runtime.authority.session;
    return Object.freeze({
      session: Object.freeze({ ...current, voiceChatRef: Object.freeze({ ...current.voiceChatRef }) }),
      surfaceId: surface.surfaceId,
      principalId: surface.epoch,
      assertCurrent: () => this.assertAudioRuntime(runtime),
      onRevoke: (callback: () => void) => this.subscribeRevocation(runtime, callback),
    });
  }

  start(request: Request, value: Start): Promise<z.infer<typeof VoiceStartSessionReplySchema>> {
    const input = VoiceLiveStartSchema.parse(value);
    const surface = this.surfaces.resolve(request, input.handle);
    this.requireReady();
    if (this.starts.has(surface.surfaceId))
      return Promise.resolve(this.failure(VoiceStartSessionReplySchema, input.call.callId, 'SESSION_STALE'));
    const debugRun = voiceDebugRunForRequest(request, VOICE_DEBUG_ROUTES.start);
    const operation = Promise.resolve().then(() => this.startOnSurface(surface, input, debugRun));
    this.starts.set(surface.surfaceId, operation);
    void operation
      .finally(() => {
        if (this.starts.get(surface.surfaceId) === operation) this.starts.delete(surface.surfaceId);
      })
      .catch(() => undefined);
    return operation;
  }

  private async startOnSurface(surface: VoiceSurface, input: Start, debugRun?: string) {
    const { call } = input;
    let reservation: SurfaceReservation | undefined;
    try {
      this.requireReady();
      this.surfaces.assertCurrent(surface);
      if (call.params.surfaceId !== surface.surfaceId) throw new VoiceWriteRejected('stale');
      const pending = this.reservations.get(surface.surfaceId);
      const replay = await this.sessions.replayStart(call.params);
      if (replay) {
        const result =
          pending?.start.call.params.startId === call.params.startId && replay.kind !== 'idConflict'
            ? await this.advanceAdmission(pending)
            : replay;
        return this.startReply(call.callId, result);
      }
      if (pending) return this.failure(VoiceStartSessionReplySchema, call.callId, 'SESSION_STALE');
      // Prove B is available before changing A's live session.
      const config = await this.localConfig(call.params.voiceChatRef);
      const plugin = this.plugins.get(config);
      if (!plugin) throw new LiveRuntimeError('PLUGIN_UNAVAILABLE');
      await this.states.load(
        call.params.voiceChatRef,
        { pluginId: config.pluginId, fixedConfigHash: fixedVoiceConfigHash(config) },
        plugin.stateFormats,
      );
      const prior = [...this.runtimes.values()].find(
        (runtime) =>
          runtime.surface === surface &&
          !runtime.fenced &&
          runtime.authority.session.voiceChatRef.voiceChatId !== call.params.voiceChatRef.voiceChatId,
      );
      const prepared = await this.sessions.prepareSurfaceStart(call.params, prior?.authority);
      if (prepared.kind === 'replay') return this.startReply(call.callId, prepared.result);
      reservation = { surface, start: input, admission: prepared.admission, predecessor: prior, debugRun };
      this.reservations.set(surface.surfaceId, reservation);
      if (prior) {
        await this.endRuntime(prior, 'chatSwitch');
        while (!prior.fenced) {
          await delay(20);
          this.requireReady();
          this.surfaces.assertCurrent(surface);
        }
      }
      const result =
        this.reservations.get(surface.surfaceId) === reservation
          ? await this.advanceAdmission(reservation)
          : (await this.sessions.replayStart(call.params))!;
      await this.reconcile();
      return this.startReply(call.callId, result);
    } catch (error) {
      if (reservation && this.reservations.get(surface.surfaceId) === reservation)
        await this.abandonAdmission(reservation);
      return this.caught(VoiceStartSessionReplySchema, call.callId, error);
    }
  }

  private startReply(callId: string, result: Awaited<ReturnType<VoiceSessionRepository['start']>>) {
    if (result.kind === 'pending') return this.failure(VoiceStartSessionReplySchema, callId, 'SESSION_STALE');
    if (result.kind === 'idConflict') return this.failure(VoiceStartSessionReplySchema, callId, 'ID_CONFLICT');
    if (result.kind === 'conflict')
      return VoiceStartSessionReplySchema.parse({
        v: 1,
        callId,
        ok: false,
        error: {
          code: 'SESSION_CONFLICT',
          message: 'This chat already has a live session.',
          recovery: 'refreshSession',
          context: {
            kind: 'sessionConflict',
            current: result.status,
            ...(result.takeover ? { takeover: result.takeover } : {}),
          },
        },
      });
    return VoiceStartSessionReplySchema.parse({ v: 1, callId, ok: true, result });
  }

  private async advanceAdmission(
    reservation: SurfaceReservation,
  ): Promise<ReturnType<VoiceSessionRepository['start']>> {
    this.requireReady();
    this.surfaces.assertCurrent(reservation.surface);
    if (reservation.predecessor && !reservation.predecessor.fenced) return { kind: 'pending' };
    const result = await this.sessions.releaseSurfaceStart(reservation.admission);
    if (result.kind === 'assigned') {
      await this.launch(reservation.surface, result.status.session, reservation.debugRun);
      await this.sessions.completeSurfaceStart(reservation.admission);
      this.reservations.delete(reservation.surface.surfaceId);
    } else if (result.kind !== 'reserved') await this.abandonAdmission(reservation);
    return result;
  }

  private async abandonAdmission(reservation: SurfaceReservation): Promise<void> {
    await this.sessions.abandonSurfaceStart(reservation.admission);
    await this.sessions.completeSurfaceStart(reservation.admission);
    this.reservations.delete(reservation.surface.surfaceId);
  }

  async text(request: Request, value: z.infer<typeof VoiceLiveTextSchema>) {
    const input = VoiceLiveTextSchema.parse(value);
    const surface = this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      const runtime = this.runtime(surface, input.session);
      const stored = await this.records.submitText(runtime.authority, input.call.params);
      runtime.debug?.link({ source: 'typed', id: stored.inputId }, stored.messageId);
      const claim = await this.records.claimApplication(runtime.authority, stored.inputId);
      if (claim.claimed) {
        this.rememberWorkContext(runtime, 'user', input.call.params.text);
        await this.acceptWorkTurn(runtime, { source: 'typed', id: stored.inputId }, input.call.params.text);
        this.notify(runtime, 'textAccepted', {
          inputId: stored.inputId,
          messageId: stored.messageId,
          historySeq: stored.historySeq,
          text: input.call.params.text,
        });
        // The unknown claim is durable before control reaches any asynchronous adapter code.
        const operation = Promise.resolve().then(async () => {
          this.assertRuntime(runtime);
          let output: unknown;
          try {
            output = await runtime.adapter!.input({
              ...stored,
              text: input.call.params.text,
            });
          } catch {
            // A lost connected reply remains unknown. Actual ending failure must precede producer settlement.
            if (!runtime.fenced) await this.latchEndingFailure(runtime);
            return;
          }
          const reply = VoicePluginSessionEventSchema.parse(output);
          this.assertRuntime(runtime);
          await this.receipts.observe(runtime.authority, reply);
          if (
            reply.type !== 'inputApplied' ||
            reply.payload.inputId !== stored.inputId ||
            reply.payload.messageId !== stored.messageId
          )
            throw new VoiceRecordConflict('ID_CONFLICT');
          await this.event(runtime, reply);
        });
        this.track(runtime, operation);
      }
      this.assertRuntime(runtime, true);
      const result = (await this.inputs.forResume(input.session.voiceChatRef, stored.historySeq - 1, 1))[0];
      return VoiceSubmitTextReplySchema.parse({
        v: 1,
        callId: input.call.callId,
        ok: true,
        result: {
          inputId: result.inputId,
          messageId: result.messageId,
          historySeq: result.historySeq,
          inputStatus: result.inputStatus,
        },
      });
    } catch (error) {
      return this.caught(VoiceSubmitTextReplySchema, input.call.callId, error);
    }
  }

  async end(request: Request, value: z.infer<typeof VoiceLiveEndSchema>) {
    const input = VoiceLiveEndSchema.parse(value);
    const surface = this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      const result = await this.sessions.end(input.session, surface.surfaceId, input.call.params);
      await this.reconcile();
      if ('kind' in result) return this.failure(VoiceEndSessionReplySchema, input.call.callId, 'ID_CONFLICT');
      return VoiceEndSessionReplySchema.parse({ v: 1, callId: input.call.callId, ok: true, result });
    } catch (error) {
      return this.caught(VoiceEndSessionReplySchema, input.call.callId, error);
    }
  }

  async heartbeat(request: Request, value: z.infer<typeof VoiceLiveHeartbeatSchema>) {
    const input = VoiceLiveHeartbeatSchema.parse(value);
    const surface = this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      const runtime = this.runtime(surface, input.event.session);
      const prior = runtime.heartbeat;
      const source = runtime.authority.session.voiceChatRef;
      let status;
      if (prior && input.event.seq <= prior.seq) {
        if (input.event.seq !== prior.seq || input.event.eventId !== prior.eventId)
          throw new VoiceWriteRejected('stale');
        status = await this.sessions.status(source);
      } else {
        runtime.heartbeat = { seq: input.event.seq, eventId: input.event.eventId };
        status = await this.sessions.heartbeat(runtime.authority);
        await this.reconcile();
      }
      return VoiceLiveStatusSchema.parse({
        status,
        workTargetRevision: await this.routing.currentTargetRevision(source),
      });
    } catch (error) {
      if (error instanceof VoiceWriteRejected) throw new ConflictException('The voice session is no longer active.');
      throw error;
    }
  }

  async status(request: Request, value: z.infer<typeof VoiceLiveStatusRequestSchema>) {
    const input = VoiceLiveStatusRequestSchema.parse(value);
    this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      await this.localConfig(input.voiceChatRef);
    } catch (error) {
      if (error instanceof HistoryError) throw new ForbiddenException('This voice chat is unavailable.');
      throw error;
    }
    return VoiceLiveStatusSchema.parse({ status: await this.sessions.status(input.voiceChatRef) });
  }

  captions(request: Request, input: z.infer<typeof VoiceCaptionStreamSchema>) {
    const surface = this.surfaces.resolve(request, input.handle);
    this.requireReady();
    let runtime: Runtime;
    try {
      runtime = this.runtime(surface, input.session);
    } catch (error) {
      if (error instanceof VoiceWriteRejected || error instanceof HistoryError)
        throw new ConflictException('The voice session is no longer active.');
      throw error;
    }
    return (send: (event: VoiceCaptionStreamEvent) => boolean, close: () => void) =>
      runtime.captions.subscribe(
        input.afterSeq,
        (event) => {
          try {
            this.surfaces.assertCurrent(runtime.surface);
            this.assertRuntime(runtime, runtime.ending);
          } catch {
            return false;
          }
          return send(event);
        },
        close,
      );
  }

  async captionHistory(request: Request, input: z.infer<typeof VoiceCaptionHistoryRequestSchema>) {
    this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      await this.localConfig(input.voiceChatRef);
      return VoiceCaptionHistorySchema.parse({
        items: await this.historyRecords.captionPresentation(input.voiceChatRef, input.messageIds),
      });
    } catch (error) {
      if (error instanceof HistoryError) throw new ForbiddenException('This voice chat is unavailable.');
      throw error;
    }
  }

  async debugHistory(request: Request, input: z.infer<typeof VoiceDebugHistoryRequestSchema>) {
    const runId = voiceDebugRunForRequest(request, VOICE_DEBUG_ROUTES.history);
    if (!runId) throw new ForbiddenException('Voice diagnostics require an opted-in desktop launch.');
    const surface = this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      await this.localConfig(input.voiceChatRef);
      return VoiceDebugHistorySchema.parse({
        entries: input.keepSurface
          ? []
          : this.voiceDebug.history({
              runId,
              surfaceId: surface.surfaceId,
              voiceChatRef: input.voiceChatRef,
            }),
      });
    } catch (error) {
      if (error instanceof HistoryError) throw new ForbiddenException('This voice chat is unavailable.');
      throw error;
    }
  }

  private async launch(surface: VoiceSurface, session: SessionRef, debugRun?: string): Promise<void> {
    if (this.runtimes.has(session.sessionId)) return;
    const snapshot = await this.sessions.snapshot(session);
    this.surfaces.assertCurrent(surface);
    await this.localConfig(session.voiceChatRef);
    this.surfaces.assertCurrent(surface);
    const runtime: Runtime = {
      authority: await this.sessions.binding(session),
      surface,
      config: snapshot.config,
      fenced: false,
      ending: false,
      endingProducerFailed: false,
      secrets: new Set(),
      revoke: new Set(),
      pending: new Set(),
      hostSeq: 0,
      captions: new VoiceCaptionFeed(session),
      ...(debugRun
        ? {
            debug: this.voiceDebug.begin({
              runId: debugRun,
              surfaceId: surface.surfaceId,
              sessionId: session.sessionId,
              voiceChatRef: session.voiceChatRef,
            }),
          }
        : {}),
      workActive: false,
      workContext: [],
      provenWorkTargets: new Map(),
      nativeWorkActions: this.plugins.get(snapshot.config)?.nativeWorkActions === true,
    };
    this.runtimes.set(session.sessionId, runtime);
    let stage: 'plugin' | 'checkpoint' | 'history' | 'bootstrap' = 'plugin';
    const boot = Promise.resolve().then(async () => {
      this.assertRuntime(runtime);
      const plugin = this.plugins.get(runtime.config);
      if (!plugin) throw new LiveRuntimeError('PLUGIN_UNAVAILABLE');
      stage = 'checkpoint';
      const state = await this.states.load(session.voiceChatRef, runtime.authority, plugin.stateFormats);
      stage = 'history';
      const historyAnchor = await this.historyRecords.resumeAnchor(session.voiceChatRef);
      const page = await this.readHistory(
        runtime,
        GetChatHistoryCallSchema.parse({
          v: 1,
          callId: randomUUID(),
          op: 'getChatHistory',
          params: {
            chatRef: { type: 'voice', ...session.voiceChatRef },
            selection: plugin.resumeHistory ?? { kind: 'all' },
          },
        }),
      );
      this.assertRuntime(runtime);
      if (!page.ok) throw new LiveRuntimeError(page.error.code);
      const currentAnchor = await this.historyRecords.resumeAnchor(session.voiceChatRef);
      if (currentAnchor.head !== historyAnchor.head || currentAnchor.revision !== historyAnchor.revision)
        throw new LiveRuntimeError('HISTORY_CHANGED');
      runtime.expectedReadyHistorySeq = historyAnchor.head;
      stage = 'bootstrap';
      const bootstrap = VoiceSessionBootstrapSchema.parse({
        session,
        effectiveConfig: {
          profileId: runtime.config.profileId,
          fixedConfig: runtime.config.fixedConfig,
          mutableConfig: runtime.config.mutableConfig,
        },
        configRevision: runtime.config.configRevision,
        ...(state ? { state } : {}),
        historyHeadSeq: runtime.expectedReadyHistorySeq,
        historySnapshot: plugin.resumeHistory
          ? await this.confirmedHistory(session.voiceChatRef, page.result)
          : page.result,
      });
      runtime.adapter = plugin.create(this.host(runtime, plugin.resumeHistory !== undefined));
      try {
        await runtime.adapter.start(bootstrap);
      } catch {
        if (!runtime.fenced) {
          this.logger.warn('Voice session could not start (transport).');
          await this.endRuntime(runtime, 'failure');
        }
      }
    });
    this.track(
      runtime,
      boot.catch(async () => {
        if (!runtime.fenced && !runtime.ending) {
          this.logger.warn(`Voice session could not start (${stage}).`);
          await this.endRuntime(runtime, 'failure');
        }
      }),
    );
  }

  private host(runtime: Runtime, confirmedOnly: boolean): VoiceLiveHost {
    return Object.freeze({
      ...(runtime.debug ? { voiceDebug: true as const } : {}),
      assertCurrent: (ending?: boolean) => this.assertRuntime(runtime, ending),
      failed: async () => {
        if (runtime.fenced) return;
        await this.latchEndingFailure(runtime);
        await this.endRuntime(runtime, 'failure');
      },
      event: async (value: unknown) => await this.event(runtime, value),
      caption: (session: SessionRef, update: Parameters<NonNullable<VoiceLiveHost['caption']>>[1]) => {
        if (!sameVoiceSession(runtime.authority.session, session)) throw new VoiceWriteRejected('stale');
        if (runtime.ending || runtime.fenced) return;
        try {
          this.assertRuntime(runtime);
        } catch (error) {
          runtime.captions.close();
          if (error instanceof VoiceWriteRejected || error instanceof HistoryError) return;
          throw error;
        }
        if (update.role === 'assistant') this.closeWorkSpeech(runtime);
        runtime.captions.publish(update);
      },
      debugStep: (session: SessionRef, turn: VoiceProfileWorkActionTurn, step: VoiceDebugPluginStep) => {
        const trace = runtime.debug;
        if (!trace || !sameVoiceSession(runtime.authority.session, session) || !trace.linked(turn)) return;
        try {
          this.assertRuntime(runtime);
        } catch {
          return;
        }
        trace.add(
          turn,
          projectVoiceDebugPluginStep(step, { secrets: runtime.secrets, patterns: this.redaction?.extraPatterns() }),
        );
      },
      microphoneFinal: async (value: unknown) =>
        await this.event(runtime, VoiceMicrophoneFinalEventSchema.parse(value), true),
      workAction: (turn: VoiceProfileWorkActionTurn, action: VoiceProfileWorkAction) =>
        this.debugWorkAction(runtime, turn, action),
      workEvents: async (request: VoiceProfileWorkEventsRequest) => await this.workEventRequest(runtime, request),
      interruptWorkTurn: (turn: VoiceProfileWorkActionTurn) => {
        const active = runtime.workTurn?.identity;
        if (active?.source === turn.source && active.id === turn.id) runtime.workTurn = undefined;
      },
      beginCheckpoint: async (writeId: string) => await this.beginCheckpoint(runtime, writeId),
      history: async (call: Parameters<VoiceLiveHost['history']>[0]) => {
        const reply = await this.readHistory(runtime, call);
        return reply.ok && confirmedOnly
          ? GetChatHistoryReplySchema.parse({
              ...reply,
              result: await this.confirmedHistory(runtime.authority.session.voiceChatRef, reply.result),
            })
          : reply;
      },
      currentWorkHistory: (request: Parameters<VoiceLiveHost['currentWorkHistory']>[0]) =>
        this.prepareCurrentWorkHistory(runtime, request),
      readWork: (call: Parameters<VoiceLiveHost['readWork']>[0]) => this.readWork(runtime, call),
      inputs: async (after = 0) => {
        this.assertRuntime(runtime);
        return await this.inputs.forResume(runtime.authority.session.voiceChatRef, after);
      },
      credential: (slot: string) => this.credential(runtime, slot),
      onRevoke: (callback: () => void) => {
        return this.subscribeRevocation(runtime, callback);
      },
    });
  }

  private debugWorkAction(runtime: Runtime, turn: VoiceProfileWorkActionTurn, action: VoiceProfileWorkAction) {
    const trace = runtime.debug;
    if (!trace?.linked(turn)) return this.executeWorkAction(runtime, turn, action);
    const redaction = { secrets: runtime.secrets, patterns: this.redaction?.extraPatterns() };
    const capture = (project: () => ReturnType<typeof projectVoiceDebugDispatch>) => {
      try {
        this.assertRuntime(runtime);
        trace.add(turn, project());
      } catch {
        // A diagnostic failure cannot affect the real action or its reply.
      }
    };
    const operation = this.executeWorkAction(runtime, turn, action);
    queueMicrotask(() => capture(() => projectVoiceDebugDispatch(action, redaction)));
    return operation.then((result) => {
      queueMicrotask(() => capture(() => projectVoiceDebugReply(result, redaction)));
      return result;
    });
  }

  private async event(runtime: Runtime, value: unknown, microphone = false) {
    this.assertRuntime(runtime, true);
    const event = VoicePluginSessionEventSchema.parse(value);
    if (!sameVoiceSession(event.session, runtime.authority.session)) throw new VoiceWriteRejected('stale');
    if (event.type === 'pluginFailed') await this.latchEndingFailure(runtime);
    if (event.type === 'pluginReady' || event.type === 'pluginFailed') {
      await this.receipts.observe(runtime.authority, event);
      if (event.type === 'pluginReady' && event.payload.throughHistorySeq !== runtime.expectedReadyHistorySeq)
        throw new VoiceRecordConflict('HISTORY_INCOMPLETE');
      const result = await this.sessions.lifecycle(runtime.authority, event);
      if (event.type === 'pluginReady' && !runtime.flushWriteId) {
        runtime.flushWriteId = randomUUID();
        await this.records.admitCheckpoint(runtime.authority, runtime.flushWriteId);
      }
      await this.reconcile();
      this.notify(runtime, 'sessionStatus', { state: result.state, statusRevision: result.statusRevision });
      if (event.type === 'pluginReady')
        queueMicrotask(() => {
          void this.replayWorkEvents(runtime).catch(() => undefined);
        });
      return result;
    }
    const result = await this.records.acceptRecordEvent(runtime.authority, event);
    this.assertRuntime(runtime, true);
    const historyOnlyUserSpeech =
      !microphone &&
      event.type === 'transcriptUpdated' &&
      event.payload.role === 'user' &&
      !event.payload.inputId &&
      this.plugins.get(runtime.config)?.unacceptedSpeechIsHistoryOnly === true;
    if (event.type === 'transcriptUpdated' && 'freshFinal' in result && result.freshFinal) {
      if (event.payload.role === 'user' && !event.payload.inputId && !historyOnlyUserSpeech)
        runtime.debug?.link({ source: 'microphone', id: event.payload.utteranceId }, result.messageId);
      if (microphone) {
        await this.acceptWorkTurn(
          runtime,
          { source: 'microphone', id: event.payload.utteranceId },
          event.payload.text,
          event.payload.presentation,
        );
      } else if (!historyOnlyUserSpeech) {
        this.closeWorkSpeech(runtime);
        if (event.payload.role === 'user' && !event.payload.inputId) {
          if (runtime.lastUserWorkTurn) runtime.lastUserWorkTurn.continuationClosed = true;
          runtime.workClarification = undefined;
        }
      }
    }
    if (
      event.type === 'transcriptUpdated' &&
      'freshFinal' in result &&
      result.freshFinal &&
      (event.payload.role === 'assistant' || !event.payload.inputId)
    ) {
      if (!historyOnlyUserSpeech) this.rememberWorkContext(runtime, event.payload.role, event.payload.text);
      const { role, utteranceId, revision, phase, text, presentation } = event.payload;
      if (presentation && phase === 'final')
        runtime.captions.publish({
          role,
          utteranceId,
          revision,
          phase,
          text,
          presentation,
          stored: { messageId: result.messageId, historySeq: result.historySeq },
        });
    }
    if (event.type === 'transcriptUpdated' && event.payload.phase === 'final')
      this.notify(runtime, 'transcriptStored', {
        utteranceId: event.payload.utteranceId,
        revision: event.payload.revision,
        messageId: result.messageId,
        historySeq: result.historySeq,
      });
    return result;
  }

  private closeWorkSpeech(runtime: Runtime): void {
    if (runtime.lastUserWorkTurn) runtime.lastUserWorkTurn.speech = undefined;
  }

  private async acceptWorkTurn(
    runtime: Runtime,
    identity: VoiceProfileWorkActionTurn,
    text: string,
    speech?: WorkSpeechPosition,
  ): Promise<void> {
    if (!runtime.nativeWorkActions) return;
    const pending = runtime.workClarification;
    if (pending) {
      if (pending.next || pending.expiresAt <= Date.now()) runtime.workClarification = undefined;
      else pending.next = identity;
    }
    const field = runtime.workFieldClarification;
    if (field) {
      if (field.next || field.expiresAt <= Date.now()) runtime.workFieldClarification = undefined;
      else field.next = identity;
    }
    const activation = runtime.workActivation;
    if (activation) {
      if (activation.next || activation.expiresAt <= Date.now()) runtime.workActivation = undefined;
      else activation.next = identity;
    }
    const previous = runtime.lastUserWorkTurn;
    const acceptedAt = Date.now();
    const targetRevision = await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef);
    const precursor =
      identity.source === 'microphone' &&
      speech &&
      previous?.identity.source === 'microphone' &&
      previous.speech &&
      !previous.claimed &&
      !runtime.workActive &&
      previous.identity.id !== identity.id &&
      previous.speech.blockOrder === speech.blockOrder &&
      previous.speech.fragmentOrder < speech.fragmentOrder &&
      acceptedAt >= previous.acceptedAt &&
      acceptedAt - previous.acceptedAt <= workSpeechGapMs &&
      targetRevision === previous.targetRevision &&
      Buffer.byteLength(previous.text) + 1 + Buffer.byteLength(text) <= workSpeechBytes
        ? previous.text
        : undefined;
    runtime.workTurn = runtime.lastUserWorkTurn = {
      identity,
      text,
      acceptedAt,
      expiresAt: acceptedAt + workTurnLifetime,
      targetRevision,
      previousText: previous && previous.expiresAt > acceptedAt ? previous.text : undefined,
      previousRequest:
        previous &&
        !previous.claimed &&
        !previous.continuationClosed &&
        !runtime.workActive &&
        previous.expiresAt > acceptedAt &&
        Buffer.byteLength(previous.text) + Buffer.byteLength(text) <= workSpeechBytes
          ? {
              identity: previous.identity,
              text: previous.text,
              expiresAt: previous.expiresAt,
              targetRevision: previous.targetRevision,
            }
          : undefined,
      speech,
      precursor,
    };
  }

  private async executeWorkAction(
    runtime: Runtime,
    identity: VoiceProfileWorkActionTurn,
    action: VoiceProfileWorkAction,
  ): Promise<VoiceProfileWorkActionResult> {
    this.assertRuntime(runtime);
    const turn = runtime.workTurn;
    if (
      !turn ||
      turn.expiresAt <= Date.now() ||
      turn.identity.source !== identity.source ||
      turn.identity.id !== identity.id
    )
      return { status: 'unavailable' };
    const actions = this.workActions;
    if (
      !actions?.executeAuthorized ||
      !actions.pinWorkTarget ||
      this.hasSecret(runtime, turn.text) ||
      this.hasSecret(runtime, action)
    )
      return { status: 'unavailable' };
    const key = JSON.stringify(action);
    if (turn.action) return turn.action.key === key ? turn.action.result : { status: 'unavailable' };
    turn.claimed = true;
    if (runtime.workActive) return { status: 'unavailable' };
    const speech = turn.speech;
    const precursor =
      speech &&
      turn.precursor &&
      action.name === 'sendWorkMessage' &&
      !action.clarificationId &&
      !action.reference &&
      !action.continuation &&
      action.evidence &&
      action.text &&
      !turn.text.includes(action.evidence) &&
      turn.precursor.includes(action.evidence) &&
      turn.text.includes(action.text)
        ? turn.precursor
        : undefined;
    if (
      precursor &&
      turn.targetRevision !== (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef))
    )
      return { status: 'conflict' };
    const priorExpires =
      action.name === 'sendWorkMessage' && action.continuation ? turn.previousRequest?.expiresAt : undefined;
    const grounded = precursor ? { ...turn, text: `${precursor}\n${turn.text}` } : turn;
    if (precursor && this.hasSecret(runtime, precursor)) return { status: 'unavailable' };
    const decision = await this.groundWorkAction(runtime, grounded, action, actions.pinWorkTarget.bind(actions));
    // Another callback may set this mutable field while grounding awaits.
    const claimedAction = (turn as AcceptedWorkTurn).action;
    if (claimedAction) return claimedAction.key === key ? claimedAction.result : { status: 'unavailable' };
    if ('status' in decision) {
      if (decision.clarification || decision.status === 'cancelled')
        turn.action = { key, result: Promise.resolve(decision) };
      return decision;
    }
    const linkedRevision =
      'clarificationId' in action && action.clarificationId
        ? action.name === 'sendWorkMessage' || action.name === 'resolveProposedSend'
          ? runtime.workClarification?.targetRevision
          : runtime.workFieldClarification?.targetRevision
        : undefined;
    const defaultRevision =
      linkedRevision ?? (precursor || this.usesActiveDefault(action) ? turn.targetRevision : undefined);
    runtime.workClarification = undefined;
    runtime.workFieldClarification = undefined;
    const intent = decision;
    let targetConflict = false;
    const controller = new AbortController();
    const runtimeLease = this.runtimeLease(runtime);
    const unlisten = runtimeLease.onRevoke(() => controller.abort());
    const lease: VoiceWorkLease = {
      ...runtimeLease,
      assertCurrent: async () => {
        runtimeLease.assertCurrent();
        if (runtime.workTurn !== turn || turn.expiresAt <= Date.now()) throw new VoiceWriteRejected('stale');
        if (
          (priorExpires !== undefined && (priorExpires <= Date.now() || turn.continuationClosed)) ||
          (action.name === 'resolveProposedSend' && turn.continuationClosed)
        )
          throw new VoiceWriteRejected('stale');
        if (precursor && (turn.speech !== speech || turn.precursor !== precursor))
          throw new VoiceWriteRejected('stale');
        if (
          defaultRevision !== undefined &&
          defaultRevision !== (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef))
        ) {
          targetConflict = true;
          throw new VoiceWriteRejected('stale');
        }
        runtimeLease.assertCurrent();
        if (runtime.workTurn !== turn || turn.expiresAt <= Date.now()) throw new VoiceWriteRejected('stale');
      },
    };
    runtime.workActive = true;
    const turnId = `${identity.source === 'typed' ? 'input' : 'microphone'}:${identity.id}`;
    const result = Promise.resolve()
      .then(async (): Promise<VoiceWorkActionResult | VoiceConfirmedActionResult> => {
        const accepted = { id: turnId, text: turn.text };
        if (intent.op === 'answer') {
          const question = await this.workEvents?.question(this.workEventAccess(runtime), intent.questionId);
          if (!question || !this.agui)
            return { status: 'unavailable', message: 'This work question is no longer available.' };
          const assertAccess = async () => {
            await lease.assertCurrent();
            const current = await this.workEvents!.question(this.workEventAccess(runtime), intent.questionId);
            await lease.assertCurrent();
            if (
              !current ||
              current.requestId !== question.requestId ||
              current.runId !== question.runId ||
              current.threadRef.instanceId !== question.threadRef.instanceId ||
              current.threadRef.threadId !== question.threadRef.threadId
            )
              throw new VoiceWriteRejected('stale');
          };
          const answered = await this.agui.resumeTrackedWork(
            { ...question, value: intent.answer },
            controller.signal,
            assertAccess,
          );
          return {
            status: answered ? 'done' : 'unavailable',
            message: answered
              ? 'The answer was sent to the original work question.'
              : 'This work question is no longer pending.',
          };
        }
        if (intent.op === 'resolveActivation') {
          runtime.workActivation = undefined;
          if (!intent.activate) return { status: 'done', message: 'The current Work Thread is unchanged.' };
          const status = await actions.activateCreated?.(lease, intent.target, intent.revision, lease.assertCurrent, {
            project: intent.project,
            commandId: intent.commandId,
          });
          return {
            status: status ?? 'unavailable',
            message:
              status === 'done' ? 'The new Work Thread is now active.' : 'The new Work Thread was not activated.',
          };
        }
        if (intent.op === 'confirm')
          return this.confirmedActions!.confirmAuthorized(lease, controller.signal, accepted, intent.pendingId);
        if (intent.op === 'cancel')
          return Promise.resolve(
            this.confirmedActions!.cancelAuthorized(lease, controller.signal, turnId, intent.pendingId),
          );
        if ('threadRef' in intent)
          return this.confirmedActions!.proposeAuthorized(
            lease,
            controller.signal,
            accepted,
            intent,
            !usesRealtimeWorkActions(runtime),
          );
        return actions.executeAuthorized!(lease, controller.signal, turnId, intent);
      })
      .then(async (receipt): Promise<VoiceProfileWorkActionResult> => {
        if (targetConflict && receipt.status !== 'done') return { status: 'conflict' };
        if ('message' in receipt) {
          const pending = receipt.pending;
          const parsed = VoiceProfileWorkActionResultSchema.safeParse({
            status: receipt.status,
            message: this.workDisplayText(runtime, receipt.message, 1500),
            ...(pending && !this.hasSecret(runtime, pending)
              ? {
                  pending: {
                    id: pending.id,
                    action: pending.intent.op,
                    summary: pending.summary,
                    originalTurn: pending.originalTurn,
                    scope: pending.scope,
                  },
                }
              : {}),
          });
          return parsed.success ? parsed.data : { status: 'unknown' };
        }
        const delivery = receipt.delivery?.status;
        const activation = receipt.activation;
        const clarification =
          intent.op === 'create' &&
          activation === 'pending' &&
          receipt.target &&
          receipt.project &&
          receipt.commandId &&
          turn.targetRevision === (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef))
            ? { id: randomUUID(), field: 'activation' as const }
            : undefined;
        if (clarification && receipt.target && receipt.project && receipt.commandId) {
          runtime.workActivation = {
            id: clarification.id,
            target: receipt.target,
            project: receipt.project,
            commandId: receipt.commandId,
            revision: turn.targetRevision,
            expiresAt: Date.now() + workTurnLifetime,
          };
        }
        if (
          receipt.target &&
          !this.hasSecret(runtime, receipt.target) &&
          (receipt.status === 'done' || intent.op === 'create' || !!receipt.delivery)
        ) {
          this.rememberWorkTarget(runtime, receipt.target);
        }
        const status =
          receipt.status === 'done' && delivery
            ? ({ queued: 'queued', submitted: 'submitted', unknown: 'unknown', failed: 'unavailable' } as const)[
                delivery
              ]
            : receipt.status;
        const parsed = VoiceProfileWorkActionResultSchema.safeParse({
          status,
          ...(receipt.delivery ? { requestId: receipt.delivery.requestId } : {}),
          ...(intent.op === 'focus' && status === 'done' && receipt.title && !this.hasSecret(runtime, receipt.title)
            ? { message: this.workDisplayText(runtime, `Current work thread: ${JSON.stringify(receipt.title)}.`, 1500) }
            : {}),
          ...(receipt.error && !this.hasSecret(runtime, receipt.error)
            ? { error: { ...receipt.error, message: this.workDisplayText(runtime, receipt.error.message, 1000) } }
            : {}),
          ...(receipt.target &&
          (receipt.status === 'done' || intent.op === 'create' || !!receipt.delivery) &&
          !this.hasSecret(runtime, receipt.target)
            ? { threadRef: receipt.target }
            : {}),
          ...(receipt.title && !this.hasSecret(runtime, receipt.title)
            ? { threadTitle: this.workDisplayText(runtime, receipt.title, 200) }
            : {}),
          ...(clarification ? { clarification } : {}),
          ...(intent.op === 'create' && receipt.target
            ? {
                stages: {
                  creation: 'done',
                  ...(receipt.placement ? { placement: receipt.placement } : {}),
                  ...(activation
                    ? { activation: activation === 'pending' && !clarification ? 'conflict' : activation }
                    : {}),
                  ...(intent.text
                    ? {
                        delivery: delivery
                          ? (
                              {
                                queued: 'queued',
                                submitted: 'submitted',
                                unknown: 'unknown',
                                failed: 'unavailable',
                              } as const
                            )[delivery]
                          : receipt.status === 'unavailable'
                            ? 'unavailable'
                            : 'unknown',
                      }
                    : {}),
                },
              }
            : {}),
        });
        return parsed.success ? parsed.data : { status: 'unknown' };
      })
      .catch((): VoiceProfileWorkActionResult => ({ status: targetConflict ? 'conflict' : 'unknown' }))
      .finally(() => {
        runtime.workActive = false;
        unlisten();
      });
    turn.action = { key, result };
    this.track(runtime, result);
    return result;
  }

  private async groundWorkAction(
    runtime: Runtime,
    turn: NonNullable<Runtime['workTurn']>,
    action: VoiceProfileWorkAction,
    pinTarget: VoiceWorkActions['pinWorkTarget'],
    continuation?: { source: string; pinned?: ThreadRef; remaining: number; targetRevision?: string },
  ): Promise<NativeWorkDecision | VoiceProfileWorkActionResult> {
    const realtime = usesRealtimeWorkActions(runtime);
    const evidence = action.evidence ?? '';
    const questionHandoff = action.name === 'sendWorkMessage' && action.question === true;
    if (!realtime && (!evidence.trim() || !turn.text.includes(evidence))) return { status: 'instructionRequired' };
    if (realtime && (('reference' in action && action.reference) || ('continuation' in action && action.continuation)))
      return { status: 'instructionRequired' };
    if ('thread' in action && action.thread !== undefined) return { status: 'instructionRequired' };
    if (action.name === 'sendWorkMessage' && questionHandoff) {
      if (
        action.text !== undefined ||
        action.targetRef ||
        action.project ||
        action.targetUnresolved ||
        action.clarificationId ||
        action.continuation ||
        action.reference ||
        action.propose
      )
        return { status: 'instructionRequired' };
      action = { ...action, text: turn.text };
    }
    if (action.name === 'resolveProposedSend') {
      if (!realtime && evidence.trim() !== turn.text.trim()) return { status: 'instructionRequired' };
      const pending = runtime.workClarification;
      if (
        pending?.field !== 'send' ||
        pending.id !== action.clarificationId ||
        pending.next !== turn.identity ||
        pending.expiresAt <= Date.now()
      )
        return { status: 'stale' };
      if (!action.send) {
        runtime.workClarification = undefined;
        return { status: 'cancelled' };
      }
      if (
        pending.targetRevision !== undefined &&
        pending.targetRevision !== (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef))
      )
        return { status: 'conflict' };
      return {
        op: 'send',
        target: { kind: 'pinned', ref: pending.target, project: pending.project },
        text: pending.text,
      };
    }
    if (action.name === 'resolveCreatedThreadActivation') {
      if (!realtime && evidence.trim() !== turn.text.trim()) return { status: 'instructionRequired' };
      const pending = runtime.workActivation;
      if (
        !pending ||
        pending.id !== action.clarificationId ||
        pending.next !== turn.identity ||
        pending.expiresAt <= Date.now()
      )
        return { status: 'stale' };
      if (pending.revision !== (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef)))
        return { status: 'conflict' };
      return {
        op: 'resolveActivation',
        target: pending.target,
        project: pending.project,
        commandId: pending.commandId,
        revision: pending.revision,
        activate: action.activate,
      };
    }
    if ('clarificationId' in action && action.clarificationId && action.name !== 'sendWorkMessage') {
      const draft = runtime.workFieldClarification;
      if (
        !draft ||
        draft.id !== action.clarificationId ||
        draft.next !== turn.identity ||
        draft.expiresAt <= Date.now() ||
        draft.action.name !== action.name
      )
        return { status: 'unavailable' };
      const incoming = action as unknown as Record<string, unknown>;
      const original = draft.action as unknown as Record<string, unknown>;
      for (const [field, value] of Object.entries(original)) {
        if (
          !['evidence', 'clarificationId', 'targetUnresolved', draft.field].includes(field) &&
          incoming[field] !== undefined &&
          JSON.stringify(incoming[field]) !== JSON.stringify(value)
        )
          return { status: 'instructionRequired' };
      }
      if (
        draft.targetRevision !== undefined &&
        draft.targetRevision !== (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef))
      )
        return { status: 'conflict' };
      if (draft.field !== 'thread' && action.targetRef && !draft.action.targetRef)
        return { status: 'instructionRequired' };
      const value = incoming[draft.field];
      const selectedRef = draft.field === 'thread' ? action.targetRef : undefined;
      if (!selectedRef && (typeof value !== 'string' || (!realtime && !containsWorkName(turn.text, value))))
        return { status: 'instructionRequired' };
      const source = `${draft.source}\n${turn.text}`;
      if (Buffer.byteLength(source) > 64 * 1024 || draft.remaining <= 0) return { status: 'instructionRequired' };
      const merged = {
        ...draft.action,
        evidence: action.evidence,
        ...(selectedRef ? { targetRef: selectedRef } : { [draft.field]: value }),
      };
      delete merged.clarificationId;
      delete merged.targetUnresolved;
      return await this.groundWorkAction(runtime, { ...turn, text: source }, merged, pinTarget, {
        source,
        pinned: draft.pinned,
        remaining: draft.remaining - 1,
        targetRevision: draft.targetRevision,
      });
    }
    if (action.name === 'answerWorkQuestion') {
      const question = await this.workEvents?.question(this.workEventAccess(runtime), action.questionId);
      if (!question || !this.agui) return { status: 'unavailable' };
      const snapshot = await this.workQuestionCandidates(runtime);
      if (!snapshot.complete) return { status: 'ambiguous' };
      const candidates = snapshot.questions;
      const selected = candidates.find((candidate) => candidate.questionId === action.questionId);
      if (!selected) return { status: 'unavailable' };
      if (candidates.length > 1) {
        const referenced = candidates.filter(
          (candidate) => containsWorkName(turn.text, candidate.title) || turn.text.includes(candidate.text),
        );
        if (referenced.length !== 1 || referenced[0].questionId !== selected.questionId) return { status: 'ambiguous' };
      }
      if (!realtime && !turn.text.includes(action.answer)) return { status: 'instructionRequired' };
      if (question.answer.type === 'text')
        return action.choice === undefined
          ? { op: 'answer', questionId: action.questionId, answer: action.answer }
          : { status: 'instructionRequired' };
      const normalize = (value: string) => value.normalize('NFC').toLocaleLowerCase();
      const matching = question.answer.options.filter((option) => normalize(option) === normalize(action.answer));
      const value =
        action.choice === undefined
          ? matching.length === 1
            ? matching[0]
            : undefined
          : question.answer.options[action.choice - 1];
      if (!value) return { status: 'instructionRequired' };
      if (matching.length === 1 && value !== matching[0]) return { status: 'instructionRequired' };
      return { op: 'answer', questionId: action.questionId, answer: value };
    }
    const earlier = action.name === 'sendWorkMessage' && action.continuation ? turn.previousRequest : undefined;
    if (action.name === 'sendWorkMessage' && action.continuation) {
      const supplied = action.continuation;
      if (
        !earlier ||
        turn.continuationClosed ||
        turn.precursor ||
        earlier.expiresAt <= Date.now() ||
        this.hasSecret(runtime, earlier.text) ||
        earlier.identity.source !== supplied.turn.source ||
        earlier.identity.id !== supplied.turn.id
      )
        return { status: 'stale' };
      if (
        action.clarificationId ||
        action.reference ||
        !action.text ||
        !turn.text.includes(action.text) ||
        !supplied.evidence.trim() ||
        !earlier.text.includes(supplied.evidence)
      )
        return { status: 'instructionRequired' };
      if (earlier.targetRevision !== turn.targetRevision && this.usesActiveDefault(action))
        return { status: 'conflict' };
    }
    const literalName = (name?: string) =>
      realtime ||
      name === undefined ||
      containsWorkName(turn.text, name) ||
      (earlier !== undefined && containsWorkName(earlier.text, name));
    if (action.name === 'confirmWorkAction' || action.name === 'cancelWorkAction') {
      const pending = this.confirmedActions?.pending(this.runtimeLease(runtime));
      if (!pending || pending.id !== action.pendingId) return { status: 'stale' };
      if (
        action.name === 'confirmWorkAction' &&
        !realtime &&
        (!containsWorkName(turn.text, pending.scope.thread) ||
          ((pending.intent.op === 'move' || pending.intent.op === 'branch') &&
            (!pending.scope.branch || !containsWorkName(turn.text, pending.scope.branch))))
      )
        return { status: 'instructionRequired' };
      return { op: action.name === 'confirmWorkAction' ? 'confirm' : 'cancel', pendingId: pending.id };
    }
    if (!(action.name === 'sendWorkMessage' && action.clarificationId) && !literalName(action.project))
      return { status: 'instructionRequired' };
    if (action.name === 'createWorkThread') {
      if (!literalName(action.project) || !literalName(action.title)) return { status: 'instructionRequired' };
      if (
        !realtime &&
        (action.reference
          ? !action.text || !turn.text.includes(action.reference) || !turn.previousText?.includes(action.text)
          : action.text && !containsSeparateSpans(turn.text, evidence, action.text))
      )
        return { status: 'instructionRequired' };
      return {
        op: 'create',
        project: action.project,
        title: action.title,
        worktree: action.placement === 'worktree',
        text: action.text,
        ...(action.activation ? { activation: action.activation, targetRevision: turn.targetRevision } : {}),
      };
    }
    const pending = runtime.workClarification;
    if (realtime && !questionHandoff && !action.targetRef && !action.clarificationId && !continuation?.pinned)
      return { status: 'instructionRequired' };
    const proven = action.targetRef && runtime.provenWorkTargets.get(this.workTargetKey(action.targetRef));
    if (action.targetRef && (!proven || proven.expiresAt <= Date.now() || action.targetUnresolved))
      return { status: 'unavailable' };
    const target: VoiceSendDestination = proven
      ? { kind: 'pinned', ref: proven.ref, project: action.project }
      : { kind: 'current', project: action.project };
    if (action.name !== 'sendWorkMessage') {
      if (
        this.usesActiveDefault(action) &&
        turn.targetRevision !== (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef))
      )
        return { status: 'conflict' };
      if (action.name === 'renameWorkThread' && !literalName(action.title)) return { status: 'instructionRequired' };
      if ('branch' in action && !literalName(action.branch)) return { status: 'instructionRequired' };
      const stage = (field: WorkFieldClarification['field'], ref?: ThreadRef): VoiceProfileWorkActionResult => {
        if (continuation && continuation.remaining <= 0) return { status: 'instructionRequired' };
        const id = randomUUID();
        runtime.workFieldClarification = {
          id,
          expiresAt: Date.now() + workTurnLifetime,
          field,
          action: structuredClone(action),
          source: continuation?.source ?? turn.text,
          pinned: ref,
          remaining: continuation?.remaining ?? 2,
          targetRevision:
            continuation?.targetRevision ?? (this.usesActiveDefault(action) ? turn.targetRevision : undefined),
        };
        return { status: 'instructionRequired', clarification: { id, field } };
      };
      if (action.targetUnresolved || (action.name === 'focusWorkThread' && target.kind === 'current'))
        return stage('thread');
      const pinned = await pinTarget(
        this.runtimeLease(runtime),
        continuation?.pinned ? { kind: 'pinned', ref: continuation.pinned, project: action.project } : target,
        action.name === 'restoreWorkThread' || action.name === 'deleteWorkThread',
      );
      if (typeof pinned === 'string') return !proven && pinned !== 'ambiguous' ? stage('thread') : { status: pinned };
      if (action.name === 'renameWorkThread' && !action.title) return stage('title', pinned);
      if ((action.name === 'moveWorkThreadIntoWorktree' || action.name === 'createWorktreeBranch') && !action.branch)
        return stage('branch', pinned);
      const selected = { kind: 'pinned' as const, ref: pinned, project: action.project };
      switch (action.name) {
        case 'renameWorkThread':
          return { op: 'rename', target: selected, title: action.title! };
        case 'focusWorkThread':
          return { op: 'focus', target: selected };
        case 'forkWorkThread':
          return { op: 'fork', target: selected };
        case 'cloneWorkThread':
          return { op: 'clone', target: selected };
        case 'restoreWorkThread':
          return { op: 'restore', target: selected };
      }
      if (!this.confirmedActions) return { status: 'unavailable' };
      switch (action.name) {
        case 'archiveWorkThread':
          return { op: 'archive', threadRef: pinned, disposition: action.disposition ?? 'keep' };
        case 'deleteWorkThread':
          return { op: 'delete', threadRef: pinned, disposition: action.disposition ?? 'keep' };
        case 'syncWorktree':
          return { op: 'sync', threadRef: pinned, strategy: action.strategy ?? 'merge' };
        case 'mergeWorktree':
          return { op: 'merge', threadRef: pinned };
        case 'moveWorkThreadIntoWorktree':
          return { op: 'move', threadRef: pinned, branch: action.branch! };
        case 'createWorktreeBranch':
          return { op: 'branch', threadRef: pinned, branch: action.branch! };
        case 'handOffWorkThreadToLocal':
          return { op: 'handoff', threadRef: pinned };
      }
      return { status: 'unavailable' };
    }
    const stageProposal = async (
      ref: ThreadRef,
      text: string,
      targetRevision?: string,
    ): Promise<VoiceProfileWorkActionResult> => {
      const row = await this.threads?.get(ref.threadId);
      const workspace = row && (await this.projects.listWorkspaces()).find(({ cwd }) => cwd === row.cwd);
      if (
        !row ||
        !workspace ||
        row.archived ||
        Buffer.byteLength(text) > 1000 ||
        this.workDisplayText(runtime, text, 1000) !== text ||
        this.hasSecret(runtime, [row.title, workspace.name])
      )
        return { status: 'instructionRequired' };
      const id = randomUUID();
      runtime.workClarification = {
        id,
        expiresAt: Date.now() + workTurnLifetime,
        field: 'send',
        target: ref,
        text,
        project: row.cwd,
        targetRevision,
      };
      return {
        status: 'confirmationRequired',
        clarification: { id, field: 'send' },
        sendProposal: {
          threadTitle: this.workDisplayText(runtime, row.title || 'Work thread', 200),
          projectName: this.workDisplayText(runtime, workspace.name, 200),
          text,
        },
      };
    };
    if (action.clarificationId) {
      if (action.reference || (action.project !== undefined && action.project !== pending?.project))
        return { status: 'instructionRequired' };
      if (pending?.id !== action.clarificationId || pending.next !== turn.identity || pending.expiresAt <= Date.now())
        return { status: 'unavailable' };
      if (
        pending.targetRevision !== undefined &&
        pending.targetRevision !== (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef))
      )
        return { status: 'conflict' };
      if (
        pending.field === 'text' &&
        !action.targetRef &&
        !action.targetUnresolved &&
        action.text &&
        (realtime || turn.text.includes(action.text))
      ) {
        if (action.propose) return await stageProposal(pending.target, action.text, pending.targetRevision);
        return {
          op: 'send',
          target: { kind: 'pinned', ref: pending.target, project: pending.project },
          text: action.text,
        };
      }
      if (pending.field === 'thread' && proven && (action.text === undefined || action.text === pending.text)) {
        if (action.propose || pending.propose)
          return await stageProposal(proven.ref, pending.text, pending.targetRevision);
        return { op: 'send', target: { ...target, project: pending.project }, text: pending.text };
      }
      return { status: 'instructionRequired' };
    }
    const referenced =
      action.reference &&
      action.text &&
      turn.text.includes(action.reference) &&
      turn.previousText?.includes(action.text) &&
      !this.hasSecret(runtime, turn.previousText);
    if (
      !realtime &&
      !questionHandoff &&
      !earlier &&
      (action.reference ? !referenced : action.text && !containsSeparateSpans(turn.text, evidence, action.text))
    )
      return { status: 'instructionRequired' };
    if (
      this.usesActiveDefault(action) &&
      turn.targetRevision !== (await this.routing.currentTargetRevision(runtime.authority.session.voiceChatRef))
    )
      return { status: 'conflict' };
    const pinned = action.targetUnresolved ? 'unavailable' : await pinTarget(this.runtimeLease(runtime), target);
    if (typeof pinned !== 'string') {
      if (action.text) {
        if (action.propose)
          return await stageProposal(
            pinned,
            action.text,
            this.usesActiveDefault(action) ? turn.targetRevision : undefined,
          );
        return { op: 'send', target: { kind: 'pinned', ref: pinned, project: action.project }, text: action.text };
      }
      runtime.workClarification = {
        id: randomUUID(),
        expiresAt: Date.now() + workTurnLifetime,
        field: 'text',
        target: pinned,
        project: action.project,
        targetRevision: this.usesActiveDefault(action) ? turn.targetRevision : undefined,
      };
    } else if (action.text && !proven) {
      runtime.workClarification = {
        id: randomUUID(),
        expiresAt: Date.now() + workTurnLifetime,
        field: 'thread',
        text: action.text,
        propose: action.propose,
        project: action.project,
        targetRevision: this.usesActiveDefault(action) ? turn.targetRevision : undefined,
      };
    } else {
      return { status: pinned };
    }
    return {
      status: pinned === 'ambiguous' ? 'ambiguous' : 'instructionRequired',
      clarification: { id: runtime.workClarification.id, field: runtime.workClarification.field },
    };
  }

  private workEventAccess(runtime: Runtime): VoiceWorkEventAccess {
    const assertCurrent = async () => {
      this.assertRuntime(runtime);
      await this.sessions.assertCurrent(runtime.authority);
      this.assertAudioRuntime(runtime);
    };
    const canReadTarget = async (ref: ThreadRef) => {
      if (!(await this.deliveryHost?.ownsWorkTarget(ref))) return false;
      const row = await this.threads?.get(ref.threadId);
      this.assertRuntime(runtime);
      return !!row && !row.archived;
    };
    return {
      source: runtime.authority.session.voiceChatRef,
      assertCurrent,
      canReadTarget,
      assertAccess: async ({ threadRef }) => {
        await assertCurrent();
        if (!(await canReadTarget(threadRef))) throw new VoiceWriteRejected('stale');
        return true as const;
      },
    };
  }

  private async workEventView(runtime: Runtime, event: VoiceWorkEvent): Promise<VoiceProfileWorkEvent> {
    const result = event.result;
    const title = this.workDisplayText(
      runtime,
      (await this.threads?.get(result.threadRef.threadId))?.title || 'Work thread',
      200,
    );
    const feedback: VoiceProfileWorkFeedback =
      result.status === 'inputNeeded'
        ? {
            status: 'inputNeeded',
            requestId: result.requestId,
            threadRef: result.threadRef,
            title,
            questions: result.questions.map((question, index) => ({
              number: index + 1,
              questionId: event.questions.find((q) => q.interruptId === question.interruptId)!.questionId,
              pending: this.agui?.isTrackedWorkQuestionPending(result, question.interruptId) ?? false,
              text: this.workDisplayText(runtime, question.text, 500),
              ...(question.answer.type === 'select'
                ? { options: question.answer.options.map((option) => this.workDisplayText(runtime, option, 120)) }
                : {}),
            })),
          }
        : {
            status: result.status,
            requestId: result.requestId,
            threadRef: result.threadRef,
            title,
            summary: this.workDisplayText(runtime, result.summary, 500),
          };
    return {
      requestId: result.requestId,
      eventId: event.eventId,
      sequence: event.sequence,
      feedback,
      accepted: event.accepted,
      presented: event.presented,
      ...(event.decision ? { decision: event.decision } : {}),
    };
  }

  private async workQuestionCandidates(runtime: Runtime) {
    const questions = await Promise.all(
      (
        (await this.workEvents?.activeQuestions(
          this.workEventAccess(runtime),
          (ref, interruptId) => this.agui?.isTrackedWorkQuestionPending(ref, interruptId) ?? false,
        )) ?? []
      ).map(async (question) => ({
        questionId: question.questionId,
        title: this.workDisplayText(
          runtime,
          (await this.threads?.get(question.threadRef.threadId))?.title || 'Work thread',
          200,
        ),
        text: this.workDisplayText(runtime, question.text, 500),
        ...(question.answer.type === 'select'
          ? { options: question.answer.options.map((option) => this.workDisplayText(runtime, option, 120)) }
          : {}),
      })),
    );
    return questions.length <= 12 ? { questions, complete: true } : { questions: [], complete: false };
  }

  private async workEventRequest(
    runtime: Runtime,
    request: VoiceProfileWorkEventsRequest,
  ): Promise<VoiceProfileWorkEventsResult> {
    if (request.op === 'activeTarget') {
      this.assertRuntime(runtime);
      this.assertAudioRuntime(runtime);
      const ref = await this.routing.currentLocalTarget(runtime.authority.session.voiceChatRef);
      if (!ref || this.hasSecret(runtime, ref)) return { targetRef: null };
      this.rememberWorkTarget(runtime, ref);
      return { targetRef: ref };
    }
    if (!this.workEvents) return { accepted: false };
    const access = this.workEventAccess(runtime);
    if (request.op === 'questions') return await this.workQuestionCandidates(runtime);
    if (request.op === 'list')
      return {
        events: await Promise.all(
          (await this.workEvents.list(access, request)).map((event) => this.workEventView(runtime, event)),
        ),
      };
    if (request.op === 'accept') {
      const accepted = await this.workEvents.accept(access, request.eventId);
      const flight = this.workEventInFlight.get(runtime);
      if (accepted && flight?.eventId === request.eventId) {
        this.workEventCursor.set(runtime, flight.sequence);
        this.workEventInFlight.delete(runtime);
        queueMicrotask(() => {
          void this.replayWorkEvents(runtime).catch(() => undefined);
        });
      }
      return { accepted };
    }
    if (request.op === 'presented') return { accepted: await this.workEvents.presented(access, request.eventId) };
    if (
      request.speech &&
      (this.hasSecret(runtime, request.speech) ||
        this.workDisplayText(runtime, request.speech, 1500) !== request.speech)
    )
      return { accepted: false };
    return {
      accepted: await this.workEvents.decide(access, request.eventId, {
        relevance: request.relevance,
        ...(request.speech ? { speech: request.speech } : {}),
      }),
    };
  }

  private async replayWorkEvents(runtime: Runtime): Promise<void> {
    if (!this.workEvents || !runtime.adapter?.workEvent || this.workEventInFlight.has(runtime)) return;
    try {
      const context = runtime.workContext.map(({ role, text }) => ({
        role,
        text: this.workDisplayText(runtime, text, 1000),
      }));
      for (const event of await this.workEvents.list(this.workEventAccess(runtime), {
        pendingOnly: true,
        afterSequence: this.workEventCursor.get(runtime),
        limit: 1,
      })) {
        const flight = { eventId: event.eventId, sequence: event.sequence };
        this.workEventInFlight.set(runtime, flight);
        void runtime.adapter.workEvent(await this.workEventView(runtime, event), context).catch(() => {
          if (this.workEventInFlight.get(runtime) === flight) this.workEventInFlight.delete(runtime);
        });
      }
    } catch {
      /* A later authenticated reconnect can replay undecided events. */
    }
  }

  private async routeWorkResult(_result: TrackedWorkResult): Promise<void> {
    for (const runtime of this.runtimes.values()) await this.replayWorkEvents(runtime);
  }

  private rememberWorkContext(runtime: Runtime, role: 'user' | 'assistant', text: string): void {
    const safe = this.workDisplayText(runtime, text, 1000);
    if (!safe || this.hasSecret(runtime, safe)) return;
    if (runtime.workContext.length === 12) runtime.workContext.shift();
    runtime.workContext.push({ role, text: safe });
    while (Buffer.byteLength(JSON.stringify(runtime.workContext), 'utf8') > 12 * 1024) runtime.workContext.shift();
  }

  private hasSecret(runtime: Runtime, value: unknown): boolean {
    return [...runtime.secrets].some((secret) => containsSecret(value, secret));
  }

  private workDisplayText(runtime: Runtime, text: string, maxLength: number): string {
    for (const secret of runtime.secrets) text = text.replaceAll(secret, '[redacted]');
    return redact(text, this.redaction?.extraPatterns()).slice(0, maxLength);
  }

  private async beginCheckpoint(runtime: Runtime, writeId: string) {
    this.assertRuntime(runtime);
    if (runtime.checkpoint) throw new VoiceRecordConflict('ID_CONFLICT');
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const operation = { writeId, settled, release };
    runtime.checkpoint = operation;
    try {
      await this.records.admitCheckpoint(runtime.authority, writeId);
      this.assertRuntime(runtime);
    } catch (error) {
      if (runtime.checkpoint === operation) runtime.checkpoint = undefined;
      release();
      throw error;
    }
    return async (value: unknown) => {
      try {
        this.assertRuntime(runtime, true);
        const input = VoiceSavePluginStateParamsSchema.parse(value);
        if (input.writeId !== writeId) throw new VoiceRecordConflict('ID_CONFLICT');
        return await this.saveState(runtime, input);
      } finally {
        if (runtime.checkpoint === operation) runtime.checkpoint = undefined;
        release();
      }
    };
  }

  private async saveState(runtime: Runtime, input: z.infer<typeof VoiceSavePluginStateParamsSchema>) {
    this.assertRuntime(runtime, true);
    const plugin = this.plugins.get(runtime.config);
    if (!plugin?.stateFormats.includes(input.formatVersion)) throw new VoiceRecordConflict('STATE_INCOMPATIBLE');
    for (const secret of runtime.secrets)
      if (containsSecret(input.state, secret)) throw new VoiceRecordConflict('STATE_INCOMPATIBLE');
    return VoiceSavePluginStateResultSchema.parse(await this.records.saveCheckpoint(runtime.authority, input));
  }

  private async readHistory(runtime: Runtime, value: Parameters<VoiceLiveHost['history']>[0]) {
    this.assertRuntime(runtime);
    const call = GetChatHistoryCallSchema.parse(value);
    const ref = runtime.authority.session.voiceChatRef;
    if (
      call.params.chatRef.type !== 'voice' ||
      call.params.chatRef.instanceId !== ref.instanceId ||
      call.params.chatRef.voiceChatId !== ref.voiceChatId
    )
      throw new VoiceWriteRejected('stale');
    const reply = await this.history.get(this.principal(runtime), call);
    this.assertRuntime(runtime);
    return GetChatHistoryReplySchema.parse(reply);
  }

  private async confirmedHistory(ref: VoiceChatRef, page: HistoryPage): Promise<HistoryPage> {
    const pending = await this.inputs.unconfirmedMessages(
      ref,
      page.items.map(({ sourceEntryId }) => sourceEntryId),
    );
    const items = page.items.filter(({ sourceEntryId }) => !pending.has(sourceEntryId));
    return { ...page, items, nextCursor: items.length ? page.nextCursor : undefined };
  }

  private async prepareCurrentWorkHistory(
    runtime: Runtime,
    request: Parameters<VoiceLiveHost['currentWorkHistory']>[0],
  ) {
    const stop = new AbortController();
    const assertCurrent = () => {
      this.assertRuntime(runtime);
      this.assertAudioRuntime(runtime);
    };
    const unlisten = this.subscribeRevocation(runtime, () => stop.abort());
    try {
      return await this.selectedWork.prepare(
        {
          authority: runtime.authority,
          signal: stop.signal,
          // Voice surfaces come only from a local owner. The selected assignment scopes any peer read.
          relayAllowed: runtime.authority.session.voiceChatRef.instanceId === this.projects.instanceId,
          assertCurrent,
        },
        request,
      );
    } finally {
      unlisten();
    }
  }

  private principal(runtime: Runtime): HistoryPrincipal {
    return {
      authorize: () => {
        this.assertRuntime(runtime);
        return {
          principalId: `voice:${runtime.authority.session.sessionId}`,
          connectionId: runtime.surface.surfaceId,
          relayAllowed: false,
        };
      },
    };
  }

  private usesActiveDefault(action: VoiceProfileWorkAction): boolean {
    switch (action.name) {
      case 'createWorkThread':
      case 'focusWorkThread':
      case 'resolveCreatedThreadActivation':
      case 'resolveProposedSend':
      case 'confirmWorkAction':
      case 'cancelWorkAction':
      case 'answerWorkQuestion':
        return false;
      default:
        return !action.thread && !action.targetRef && !action.targetUnresolved && !action.clarificationId;
    }
  }

  private workTargetKey(ref: ThreadRef): string {
    return JSON.stringify([ref.instanceId, ref.threadId]);
  }

  private rememberWorkTarget(runtime: Runtime, ref: ThreadRef): void {
    if (ref.instanceId !== runtime.authority.session.voiceChatRef.instanceId) return;
    const key = this.workTargetKey(ref);
    runtime.provenWorkTargets.delete(key);
    runtime.provenWorkTargets.set(key, {
      ref: { instanceId: ref.instanceId, threadId: ref.threadId },
      expiresAt: Date.now() + 120_000,
    });
    if (runtime.provenWorkTargets.size > 256)
      runtime.provenWorkTargets.delete(runtime.provenWorkTargets.keys().next().value!);
  }

  private async readWork(runtime: Runtime, value: Parameters<VoiceLiveHost['readWork']>[0]) {
    const profileCall = VoiceProfileWorkReadCallSchema.parse(value);
    const includeArchived = profileCall.op === 'findChats' && profileCall.params.includeArchived === true;
    const call =
      profileCall.op === 'findChats'
        ? { ...profileCall, params: { ...profileCall.params, includeArchived: undefined } }
        : profileCall;
    if (call.op === 'findChats') delete call.params.includeArchived;
    const failure = (code: 'INVALID_ARGUMENT' | 'INSTANCE_UNAVAILABLE' | 'ACCESS_DENIED') =>
      VoiceProfileWorkReadReplySchema.parse({
        v: 1,
        callId: call.callId,
        ok: false,
        error: { code, message: 'The work lookup is unavailable.', recovery: 'none' },
      });
    const assertCurrent = () => {
      this.assertRuntime(runtime);
      this.assertAudioRuntime(runtime);
    };
    const hasSecret = (candidate: unknown) => [...runtime.secrets].some((secret) => containsSecret(candidate, secret));
    await assertCurrent();
    if (hasSecret(call)) return () => failure('INVALID_ARGUMENT');
    const stop = new AbortController();
    const unlisten = this.subscribeRevocation(runtime, () => stop.abort());
    const { session, surfaceId } = runtime.authority;
    let assertPeer: (() => Promise<void>) | undefined;
    try {
      if (
        includeArchived &&
        call.op === 'findChats' &&
        (call.params.instanceId ?? call.params.projectRef?.instanceId ?? session.voiceChatRef.instanceId) !==
          session.voiceChatRef.instanceId
      )
        return () => failure('INVALID_ARGUMENT');
      const reply = await this.routing.execute(call, {
        source: session.voiceChatRef,
        principalId: `voice:${session.sessionId}`,
        connectionId: JSON.stringify([surfaceId, session.sessionId, session.generation, includeArchived]),
        includeArchivedWork: includeArchived,
        allowRemote: true,
        assertCurrent,
        remote: async (owner, request) => {
          assertPeer = await this.routingPeer.pinOwner(owner);
          // Leave time for the correlated failure to reach the profile's five-second deadline.
          return this.routingPeer.read(
            owner,
            VoiceRoutingPeerCallSchema.parse(request),
            async () => {
              await assertCurrent();
              await assertPeer?.();
            },
            stop.signal,
            3500,
          );
        },
      });
      await assertCurrent();
      return async () => {
        await assertCurrent();
        try {
          await assertPeer?.();
        } catch {
          return failure('ACCESS_DENIED');
        }
        if (hasSecret(reply)) return failure('INSTANCE_UNAVAILABLE');
        const enriched =
          reply.ok && call.op === 'findChats' && 'items' in reply.result
            ? {
                ...reply,
                result: {
                  ...reply.result,
                  items: await Promise.all(
                    reply.result.items.map(async (item) => {
                      if (
                        !('chatRef' in item) ||
                        item.chatRef.type !== 'work' ||
                        item.chatRef.instanceId !== session.voiceChatRef.instanceId
                      )
                        return item;
                      const row = await this.threads?.get(item.chatRef.threadId);
                      const lastUsed = row && Math.max(row.updatedAt, row.lastOpenedAt ?? 0);
                      return row
                        ? {
                            ...item,
                            ...(lastUsed ? { lastUsedAt: new Date(lastUsed).toISOString() } : {}),
                            ...(includeArchived ? { archived: row.archived } : {}),
                          }
                        : item;
                    }),
                  ),
                },
              }
            : reply;
        const validated = VoiceProfileWorkReadReplySchema.safeParse(enriched);
        const checked = validated.success ? validated.data : VoiceProfileWorkReadReplySchema.parse(reply);
        if (checked.ok && call.op === 'findChats' && 'items' in checked.result) {
          for (const item of checked.result.items) {
            if ('chatRef' in item && item.chatRef.type === 'work') this.rememberWorkTarget(runtime, item.chatRef);
          }
        }
        if (
          checked.ok &&
          call.op === 'getChatStatus' &&
          'chatRef' in checked.result &&
          checked.result.chatRef.type === 'work'
        )
          this.rememberWorkTarget(runtime, checked.result.chatRef);
        return checked;
      };
    } finally {
      unlisten();
    }
  }

  private async credential(runtime: Runtime, slot: string): Promise<string> {
    this.assertRuntime(runtime);
    const registered = this.configuration.get(
      runtime.config.pluginId,
      runtime.config.profileId,
      runtime.config.configSchemaVersion,
    );
    if (!registered?.profile.secretSlots.includes(slot)) throw new VoiceWriteRejected('stale');
    const owner = await this.references.getChatOwner(runtime.authority.session.voiceChatRef.voiceChatId);
    const account = owner && (await this.references.getReferences(owner))[slot];
    if (!owner || !account) throw new LiveRuntimeError('PLUGIN_UNAVAILABLE');
    if (runtime.secrets.size >= 64) throw new LiveRuntimeError('PLUGIN_UNAVAILABLE');
    const value = await this.secrets.readVoiceCredentialVersion(account);
    this.assertRuntime(runtime);
    if (
      (await this.references.getChatOwner(runtime.authority.session.voiceChatRef.voiceChatId)) !== owner ||
      (await this.references.getReferences(owner))[slot] !== account
    )
      throw new VoiceWriteRejected('stale');
    runtime.secrets.add(value);
    return value;
  }

  private runtime(surface: VoiceSurface, session: SessionRef): Runtime {
    const runtime = this.runtimes.get(session.sessionId);
    if (!runtime || runtime.surface !== surface || !sameVoiceSession(runtime.authority.session, session))
      throw new VoiceWriteRejected('stale');
    this.assertRuntime(runtime);
    return runtime;
  }

  private assertRuntime(runtime: Runtime, ending = false): void {
    this.assertRuntimeSurface(runtime, ending);
  }

  private assertAudioRuntime(runtime: Runtime): void {
    this.assertRuntimeSurface(runtime, false);
    if (runtime.authority.session.voiceChatRef.instanceId !== this.projects.instanceId)
      throw new HistoryError('ACCESS_DENIED');
  }

  private assertRuntimeSurface(runtime: Runtime, ending: boolean): void {
    // This must remain before any repository access, including every continuation after an await.
    if (
      runtime.fenced ||
      this.runtimes.get(runtime.authority.session.sessionId) !== runtime ||
      (!ending && runtime.ending)
    )
      throw new VoiceWriteRejected('stale');
    if (!ending) this.surfaces.assertCurrent(runtime.surface);
  }

  private async localConfig(ref: VoiceChatRef) {
    const chat = await this.chats.get(ref);
    const config = await this.chats.getConfig(ref);
    if (!chat || !config || !(await this.projects.listWorkspaces()).some(({ cwd }) => cwd === chat.projectRef.cwd))
      throw new HistoryError('ACCESS_DENIED');
    return config;
  }
  private requireReady(): void {
    if (!this.ready) throw new ServiceUnavailableException('Live voice is unavailable.');
  }

  private async maintain(): Promise<void> {
    if (!this.ready) return;
    await this.sessions.maintain();
    for (const runtime of this.runtimes.values()) {
      if (runtime.fenced || runtime.ending) continue;
      try {
        if (!(await this.sessions.assertCurrentAudio(runtime.authority)))
          await this.endRuntime(runtime, 'connectionLost');
      } catch {
        await this.endRuntime(runtime, 'connectionLost');
      }
    }
    await this.reconcile();
    for (const reservation of this.reservations.values()) {
      try {
        await this.advanceAdmission(reservation);
      } catch {
        await this.abandonAdmission(reservation);
      }
    }
  }

  private async reconcile(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      if (runtime.fenced) continue;
      const row = await this.sessions.snapshot(runtime.authority.session);
      if (row.status.state === 'ended' || row.status.state === 'failed') await this.fence(runtime);
      else if (row.status.state === 'ending' && !runtime.ending) {
        runtime.ending = true;
        this.revoke(runtime);
        if (row.end)
          this.notify(runtime, 'sessionEnding', {
            endId: row.end.endId,
            reason: row.end.reason,
            endingDeadline: new Date(row.end.deadline).toISOString(),
          });
        this.track(
          runtime,
          this.flush(runtime).catch(async () => {
            if (!runtime.fenced) {
              this.logger.warn('Voice session could not start (transport).');
              await this.endRuntime(runtime, 'failure');
            }
          }),
        );
      }
    }
  }
  private async endRuntime(runtime: Runtime, reason: 'chatSwitch' | 'connectionLost' | 'failure') {
    if (reason === 'failure') await this.latchEndingFailure(runtime);
    const row = await this.sessions.snapshot(runtime.authority.session);
    if (!row.end)
      await this.sessions.end(runtime.authority.session, runtime.surface.surfaceId, { endId: randomUUID(), reason });
    await this.reconcile();
  }
  private async latchEndingFailure(runtime: Runtime): Promise<void> {
    const end = (await this.sessions.snapshot(runtime.authority.session)).end;
    if (end && end.reason !== 'failure' && end.reason !== 'connectionLost') runtime.endingProducerFailed = true;
  }
  private async flush(runtime: Runtime): Promise<void> {
    // A flush cannot claim a final prefix while admitted producer calls can still emit new events.
    await Promise.allSettled([...runtime.pending]);
    if (runtime.checkpoint) await runtime.checkpoint.settled;
    this.assertRuntime(runtime, true);
    if (!runtime.adapter || !runtime.flushWriteId) return;
    const row = await this.sessions.snapshot(runtime.authority.session);
    if (!row.end) return;
    const previous = await this.states.load(
      runtime.authority.session.voiceChatRef,
      runtime.authority,
      this.plugins.get(runtime.config)!.stateFormats,
    );
    const historyHead = await this.historyRecords.head(runtime.authority.session.voiceChatRef);
    const result = flushSchema.parse(
      await runtime.adapter.flush({
        endId: row.end.endId,
        writeId: runtime.flushWriteId,
        expectedRevision: previous?.revision ?? 0,
        throughHistorySeq: historyHead,
      }),
    );
    this.assertRuntime(runtime, true);
    if (result.checkpoint.writeId !== runtime.flushWriteId || result.finish.endId !== row.end.endId)
      throw new VoiceRecordConflict('ID_CONFLICT');
    const receipt = await this.saveState(runtime, result.checkpoint);
    if (
      result.finish.finalStateRevision !== receipt.revision ||
      result.finish.throughHistorySeq !== receipt.throughHistorySeq
    )
      throw new VoiceRecordConflict('ID_CONFLICT');
    if (!runtime.endingProducerFailed) await this.sessions.finish(runtime.authority, result.finish);
    await this.reconcile();
  }
  private subscribeRevocation(runtime: Runtime, callback: () => void): () => void {
    this.assertRuntime(runtime);
    runtime.revoke.add(callback);
    return () => {
      runtime.revoke.delete(callback);
    };
  }
  private revoke(runtime: Runtime): void {
    for (const callback of runtime.revoke) {
      try {
        callback();
      } catch {
        /* Revocation failure cannot reopen admission. */
      }
    }
    runtime.revoke.clear();
  }
  private notify(runtime: Runtime, type: VoiceHostSessionEvent['type'], payload: unknown): void {
    const event = VoiceHostSessionEventSchema.parse({
      v: 1,
      eventId: randomUUID(),
      session: runtime.authority.session,
      seq: ++runtime.hostSeq,
      type,
      payload,
    });
    try {
      runtime.adapter?.onHostEvent?.(event);
    } catch {
      /* Notification failure cannot undo a durable transition. */
    }
  }
  private async fence(runtime: Runtime): Promise<void> {
    if (runtime.fenced) return;
    runtime.fenced = true;
    runtime.debug?.finish();
    runtime.captions.close();
    this.revoke(runtime);
    runtime.secrets.clear();
    runtime.checkpoint?.release();
    this.runtimes.delete(runtime.authority.session.sessionId);
    await this.records.sessionClosed(runtime.authority);
    const close = Promise.resolve()
      .then(() => runtime.adapter?.close())
      .catch(() => undefined);
    this.track(runtime, close);
    this.runtimes.delete(runtime.authority.session.sessionId);
  }
  private track(runtime: Runtime, operation: Promise<unknown>): void {
    runtime.pending.add(operation);
    void operation.finally(() => runtime.pending.delete(operation)).catch(() => undefined);
  }

  async onModuleDestroy(): Promise<void> {
    this.ready = false;
    this.workResults?.unsubscribe();
    this.workTargets?.unsubscribe();
    this.surfaces.stop();
    if (this.timer) clearInterval(this.timer);
    for (const reservation of this.reservations.values()) await this.abandonAdmission(reservation);
    const runtimes = [...this.runtimes.values()];
    for (const runtime of runtimes) await this.endRuntime(runtime, 'connectionLost');
    const deadline = Math.max(
      Date.now(),
      ...(await Promise.all(
        runtimes.map(
          async (runtime) => (await this.sessions.snapshot(runtime.authority.session)).end?.deadline ?? Date.now(),
        ),
      )),
    );
    while (Date.now() < deadline && runtimes.some((runtime) => !runtime.fenced)) {
      await this.sessions.maintain();
      await this.reconcile();
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    }
    await this.sessions.maintain();
    await this.reconcile();
    for (const runtime of runtimes) if (!runtime.fenced) await this.fence(runtime);
    await Promise.race([Promise.allSettled(runtimes.flatMap((runtime) => [...runtime.pending])), delay(50)]);
  }

  private failure<S extends z.ZodType>(schema: S, callId: string, code: string): z.output<S> {
    return schema.parse({
      v: 1,
      callId,
      ok: false,
      error: {
        code,
        message: 'The voice operation could not be completed.',
        recovery: code === 'SESSION_STALE' ? 'refreshSession' : 'none',
      },
    });
  }
  private caught<S extends z.ZodType>(schema: S, callId: string, error: unknown): z.output<S> {
    if (error instanceof VoiceWriteRejected) return this.failure(schema, callId, 'SESSION_STALE');
    if (error instanceof HistoryError) return this.failure(schema, callId, error.code);
    if (error instanceof LiveRuntimeError) return this.failure(schema, callId, error.code);
    if (error instanceof VoiceRecordConflict)
      return this.failure(schema, callId, error.code === 'ID_CONFLICT' ? 'ID_CONFLICT' : 'STATE_INCOMPATIBLE');
    throw error;
  }
}

function usesRealtimeWorkActions(runtime: Runtime): boolean {
  return runtime.config.pluginId === 'pipecat' && runtime.config.profileId === 'openai-realtime';
}

function containsSeparateSpans(text: string, first: string, second: string): boolean {
  const firstStart = text.indexOf(first);
  const secondStart = text.indexOf(second);
  return (
    firstStart >= 0 &&
    secondStart >= 0 &&
    (firstStart + first.length <= text.lastIndexOf(second) || secondStart + second.length <= text.lastIndexOf(first))
  );
}

function containsWorkName(text: string, name: string): boolean {
  if (!name || name !== name.trim()) return false;
  const escaped = name.normalize('NFC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_])${escaped}(?![\\p{L}\\p{N}\\p{M}_])`, 'u').test(text.normalize('NFC'));
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}
function containsSecret(value: unknown, secret: string): boolean {
  if (typeof value === 'string') return value.includes(secret);
  if (Array.isArray(value)) return value.some((entry) => containsSecret(entry, secret));
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.entries(value).some(([key, entry]) => key.includes(secret) || containsSecret(entry, secret))
  );
}
