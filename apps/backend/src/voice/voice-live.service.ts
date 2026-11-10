import {
  Injectable,
  Inject,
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
  VoiceProfileWorkFeedbackSchema,
  VoiceMicrophoneFinalEventSchema,
  VoiceRoutingPeerCallSchema,
  type VoiceHostSessionEvent,
  type SessionRef,
  type HistoryPage,
  type VoiceChatRef,
  type VoicePluginConfigSnapshot,
  type VoiceProfileWorkFeedback,
  type VoiceProfileWorkContext,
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
import { VoiceWorkProposals } from './voice-work-proposals';
import { VoiceRoutingPeer } from './voice-routing-peer.service';
import { WorkRoutingService } from './work-routing.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceSurfaceService, type VoiceSurface } from './voice-surface.service';
import { VoiceWorkActions } from './voice-work-actions.service';
import { parseVoiceWorkIntent } from './voice-work-intent';
import { VoiceConfirmedActions } from './voice-confirmed-actions.service';
import { parseConfirmedVoiceIntent, spokenConfirmation } from './voice-confirmed-intent';
import { AguiService } from '../agui/agui.service';
import { WorkDeliveryService } from '../agui/work-delivery.service';
import { WorkDeliveryHost } from '../agui/work-delivery-host';
import type { TrackedWorkQuestion, TrackedWorkResult, TrackedWorkRunRef } from '../agui/tracked-work-result';
import { ThreadsRepository } from '../db/threads.repository';
import { RedactionService } from '../db/redaction.service';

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
const workAnswer =
  /^(?:answer|antwort)(?:\s+(?:(?:work question|question|frage)\s+)?([1-9][0-9]*|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|eins|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|elf|zwölf))?(?:\s*:\s*|\s+(?:with|is|mit|lautet)\s+)(\S[\s\S]*)$/iu;
const englishQuestionNumbers = 'one two three four five six seven eight nine ten eleven twelve'.split(' ');
const germanQuestionNumbers = 'eins zwei drei vier fünf sechs sieben acht neun zehn elf zwölf'.split(' ');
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
  workActive: boolean;
  nextQuestion: number;
  questions: Map<number, TrackedWorkRunRef & TrackedWorkQuestion>;
  announcedWorkRuns: Set<string>;
  workContext: VoiceProfileWorkContext;
  workReadback?: { id: string; turnId: string };
}
interface SurfaceReservation {
  surface: VoiceSurface;
  start: Start;
  admission: VoiceSurfaceAdmission;
  predecessor?: Runtime;
}

export interface VoiceRuntimeLease {
  readonly session: Readonly<SessionRef>;
  readonly surfaceId: string;
  readonly principalId: string;
  assertCurrent(): void;
  onRevoke(callback: () => void): () => void;
}

/** Owns live runtime provenance and asynchronous lifetime; durable ownership remains in T12. */
@Injectable()
export class VoiceLiveService implements OnModuleInit, OnModuleDestroy {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly reservations = new Map<string, SurfaceReservation>();
  private readonly starts = new Map<string, Promise<unknown>>();
  private timer?: ReturnType<typeof setInterval>;
  private ready = false;
  private workResults?: Subscription;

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
    private readonly workProposals?: VoiceWorkProposals,
    @Inject(VoiceWorkActions) private readonly workActions?: Pick<VoiceWorkActions, 'execute'>,
    private readonly agui?: AguiService,
    private readonly workDelivery?: WorkDeliveryService,
    private readonly deliveryHost?: WorkDeliveryHost,
    private readonly threads?: ThreadsRepository,
    private readonly confirmedActions?: VoiceConfirmedActions,
    private readonly redaction?: RedactionService,
  ) {}

  onModuleInit(): void {
    this.sessions.recover();
    this.historyRecords.discardTerminalReservations();
    this.ready = true;
    this.workResults = this.agui?.trackedWorkResults$.subscribe((result) => this.routeWorkResult(result));
    this.timer = setInterval(() => this.maintain(), 250);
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
    const operation = Promise.resolve().then(() => this.startOnSurface(surface, input));
    this.starts.set(surface.surfaceId, operation);
    void operation
      .finally(() => {
        if (this.starts.get(surface.surfaceId) === operation) this.starts.delete(surface.surfaceId);
      })
      .catch(() => undefined);
    return operation;
  }

  private async startOnSurface(surface: VoiceSurface, input: Start) {
    const { call } = input;
    let reservation: SurfaceReservation | undefined;
    try {
      this.requireReady();
      this.surfaces.assertCurrent(surface);
      if (call.params.surfaceId !== surface.surfaceId) throw new VoiceWriteRejected('stale');
      const pending = this.reservations.get(surface.surfaceId);
      const replay = this.sessions.replayStart(call.params);
      if (replay) {
        const result =
          pending?.start.call.params.startId === call.params.startId && replay.kind !== 'idConflict'
            ? this.advanceAdmission(pending)
            : replay;
        return this.startReply(call.callId, result);
      }
      if (pending) return this.failure(VoiceStartSessionReplySchema, call.callId, 'SESSION_STALE');
      // Prove B is available before changing A's live session.
      const config = this.localConfig(call.params.voiceChatRef);
      const plugin = this.plugins.get(config);
      if (!plugin) throw new LiveRuntimeError('PLUGIN_UNAVAILABLE');
      this.states.load(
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
      const prepared = this.sessions.prepareSurfaceStart(call.params, prior?.authority);
      if (prepared.kind === 'replay') return this.startReply(call.callId, prepared.result);
      reservation = { surface, start: input, admission: prepared.admission, predecessor: prior };
      this.reservations.set(surface.surfaceId, reservation);
      if (prior) {
        this.endRuntime(prior, 'chatSwitch');
        while (!prior.fenced) {
          await delay(20);
          this.requireReady();
          this.surfaces.assertCurrent(surface);
        }
      }
      const result =
        this.reservations.get(surface.surfaceId) === reservation
          ? this.advanceAdmission(reservation)
          : this.sessions.replayStart(call.params)!;
      this.reconcile();
      return this.startReply(call.callId, result);
    } catch (error) {
      if (reservation && this.reservations.get(surface.surfaceId) === reservation) this.abandonAdmission(reservation);
      return this.caught(VoiceStartSessionReplySchema, call.callId, error);
    }
  }

  private startReply(callId: string, result: ReturnType<VoiceSessionRepository['start']>) {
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

  private advanceAdmission(reservation: SurfaceReservation): ReturnType<VoiceSessionRepository['start']> {
    this.requireReady();
    this.surfaces.assertCurrent(reservation.surface);
    if (reservation.predecessor && !reservation.predecessor.fenced) return { kind: 'pending' };
    const result = this.sessions.releaseSurfaceStart(reservation.admission);
    if (result.kind === 'assigned') {
      this.launch(reservation.surface, result.status.session);
      this.sessions.completeSurfaceStart(reservation.admission);
      this.reservations.delete(reservation.surface.surfaceId);
    } else if (result.kind !== 'reserved') this.abandonAdmission(reservation);
    return result;
  }

  private abandonAdmission(reservation: SurfaceReservation): void {
    this.sessions.abandonSurfaceStart(reservation.admission);
    this.sessions.completeSurfaceStart(reservation.admission);
    this.reservations.delete(reservation.surface.surfaceId);
  }

  async text(request: Request, value: z.infer<typeof VoiceLiveTextSchema>) {
    const input = VoiceLiveTextSchema.parse(value);
    const surface = this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      const runtime = this.runtime(surface, input.session);
      const stored = this.records.submitText(runtime.authority, input.call.params);
      const claim = this.records.claimApplication(runtime.authority, stored.inputId);
      if (claim.claimed) {
        this.rememberWorkContext(runtime, 'user', input.call.params.text);
        const contextOnly = this.dispatchWorkTurn(runtime, {
          id: `input:${stored.inputId}`,
          text: input.call.params.text,
        });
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
              ...(contextOnly ? { contextOnly: true } : {}),
            });
          } catch {
            // A lost connected reply remains unknown. Actual ending failure must precede producer settlement.
            if (!runtime.fenced) this.latchEndingFailure(runtime);
            return;
          }
          const reply = VoicePluginSessionEventSchema.parse(output);
          this.assertRuntime(runtime);
          this.receipts.observe(runtime.authority, reply);
          if (
            reply.type !== 'inputApplied' ||
            reply.payload.inputId !== stored.inputId ||
            reply.payload.messageId !== stored.messageId
          )
            throw new VoiceRecordConflict('ID_CONFLICT');
          this.event(runtime, reply);
        });
        this.track(runtime, operation);
      }
      this.assertRuntime(runtime, true);
      const result = this.inputs.forResume(input.session.voiceChatRef, stored.historySeq - 1, 1)[0];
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

  end(request: Request, value: z.infer<typeof VoiceLiveEndSchema>) {
    const input = VoiceLiveEndSchema.parse(value);
    const surface = this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      const result = this.sessions.end(input.session, surface.surfaceId, input.call.params);
      this.reconcile();
      if ('kind' in result) return this.failure(VoiceEndSessionReplySchema, input.call.callId, 'ID_CONFLICT');
      return VoiceEndSessionReplySchema.parse({ v: 1, callId: input.call.callId, ok: true, result });
    } catch (error) {
      return this.caught(VoiceEndSessionReplySchema, input.call.callId, error);
    }
  }

  heartbeat(request: Request, value: z.infer<typeof VoiceLiveHeartbeatSchema>) {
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
        status = this.sessions.status(source);
      } else {
        runtime.heartbeat = { seq: input.event.seq, eventId: input.event.eventId };
        status = this.sessions.heartbeat(runtime.authority);
        this.reconcile();
      }
      return VoiceLiveStatusSchema.parse({ status, workTargetRevision: this.routing.currentTargetRevision(source) });
    } catch (error) {
      if (error instanceof VoiceWriteRejected) throw new ConflictException('The voice session is no longer active.');
      throw error;
    }
  }

  status(request: Request, value: z.infer<typeof VoiceLiveStatusRequestSchema>) {
    const input = VoiceLiveStatusRequestSchema.parse(value);
    this.surfaces.resolve(request, input.handle);
    this.requireReady();
    try {
      this.localConfig(input.voiceChatRef);
    } catch (error) {
      if (error instanceof HistoryError) throw new ForbiddenException('This voice chat is unavailable.');
      throw error;
    }
    return VoiceLiveStatusSchema.parse({ status: this.sessions.status(input.voiceChatRef) });
  }

  private launch(surface: VoiceSurface, session: SessionRef): void {
    if (this.runtimes.has(session.sessionId)) return;
    const snapshot = this.sessions.snapshot(session);
    const runtime: Runtime = {
      authority: this.sessions.binding(session),
      surface,
      config: snapshot.config,
      fenced: false,
      ending: false,
      endingProducerFailed: false,
      secrets: new Set(),
      revoke: new Set(),
      pending: new Set(),
      hostSeq: 0,
      workActive: false,
      nextQuestion: 0,
      questions: new Map(),
      announcedWorkRuns: new Set(),
      workContext: [],
    };
    this.runtimes.set(session.sessionId, runtime);
    const boot = Promise.resolve().then(async () => {
      this.assertRuntime(runtime);
      const plugin = this.plugins.get(runtime.config);
      if (!plugin) throw new LiveRuntimeError('PLUGIN_UNAVAILABLE');
      const state = this.states.load(session.voiceChatRef, runtime.authority, plugin.stateFormats);
      const historyAnchor = this.historyRecords.resumeAnchor(session.voiceChatRef);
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
      const currentAnchor = this.historyRecords.resumeAnchor(session.voiceChatRef);
      if (currentAnchor.head !== historyAnchor.head || currentAnchor.revision !== historyAnchor.revision)
        throw new LiveRuntimeError('HISTORY_CHANGED');
      runtime.expectedReadyHistorySeq = historyAnchor.head;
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
        historySnapshot: plugin.resumeHistory ? this.confirmedHistory(session.voiceChatRef, page.result) : page.result,
      });
      runtime.adapter = plugin.create(this.host(runtime, plugin.resumeHistory !== undefined));
      try {
        await runtime.adapter.start(bootstrap);
      } catch {
        if (!runtime.fenced) this.endRuntime(runtime, 'failure');
      }
    });
    this.track(
      runtime,
      boot.catch(() => {
        if (!runtime.fenced && !runtime.ending) {
          this.endRuntime(runtime, 'failure');
        }
      }),
    );
  }

  private host(runtime: Runtime, confirmedOnly: boolean): VoiceLiveHost {
    return Object.freeze({
      assertCurrent: (ending?: boolean) => this.assertRuntime(runtime, ending),
      failed: () => {
        if (runtime.fenced) return;
        this.latchEndingFailure(runtime);
        this.endRuntime(runtime, 'failure');
      },
      event: (value: unknown) => this.event(runtime, value),
      microphoneFinal: (value: unknown) => this.event(runtime, VoiceMicrophoneFinalEventSchema.parse(value), true),
      workReadbackSent: (id: string) => {
        const readback = runtime.workReadback;
        if (readback?.id !== id) return;
        this.assertRuntime(runtime);
        runtime.workReadback = undefined;
        this.confirmedActions?.noteReadbackSent(this.runtimeLease(runtime), readback.turnId);
      },
      beginCheckpoint: (writeId: string) => this.beginCheckpoint(runtime, writeId),
      history: async (call: Parameters<VoiceLiveHost['history']>[0]) => {
        const reply = await this.readHistory(runtime, call);
        return reply.ok && confirmedOnly
          ? GetChatHistoryReplySchema.parse({
              ...reply,
              result: this.confirmedHistory(runtime.authority.session.voiceChatRef, reply.result),
            })
          : reply;
      },
      currentWorkHistory: (request: Parameters<VoiceLiveHost['currentWorkHistory']>[0]) =>
        this.prepareCurrentWorkHistory(runtime, request),
      readWork: (call: Parameters<VoiceLiveHost['readWork']>[0]) => this.readWork(runtime, call),
      proposeCurrentWork: (text: string) => {
        if ([...runtime.secrets].some((secret) => containsSecret(text, secret))) return false;
        return this.workProposals?.stage(this.runtimeLease(runtime), text) ?? false;
      },
      inputs: (after = 0) => {
        this.assertRuntime(runtime);
        return this.inputs.forResume(runtime.authority.session.voiceChatRef, after);
      },
      credential: (slot: string) => this.credential(runtime, slot),
      onRevoke: (callback: () => void) => {
        return this.subscribeRevocation(runtime, callback);
      },
    });
  }

  private event(runtime: Runtime, value: unknown, microphone = false) {
    this.assertRuntime(runtime, true);
    const event = VoicePluginSessionEventSchema.parse(value);
    if (!sameVoiceSession(event.session, runtime.authority.session)) throw new VoiceWriteRejected('stale');
    if (event.type === 'pluginFailed') this.latchEndingFailure(runtime);
    if (event.type === 'pluginReady' || event.type === 'pluginFailed') {
      this.receipts.observe(runtime.authority, event);
      if (event.type === 'pluginReady' && event.payload.throughHistorySeq !== runtime.expectedReadyHistorySeq)
        throw new VoiceRecordConflict('HISTORY_INCOMPLETE');
      const result = this.sessions.lifecycle(runtime.authority, event);
      if (event.type === 'pluginReady' && !runtime.flushWriteId) {
        runtime.flushWriteId = randomUUID();
        this.records.admitCheckpoint(runtime.authority, runtime.flushWriteId);
      }
      this.reconcile();
      this.notify(runtime, 'sessionStatus', { state: result.state, statusRevision: result.statusRevision });
      return result;
    }
    const result = this.records.acceptRecordEvent(runtime.authority, event);
    if (microphone && event.type === 'transcriptUpdated' && 'freshFinal' in result && result.freshFinal) {
      this.dispatchWorkTurn(runtime, { id: `microphone:${event.payload.utteranceId}`, text: event.payload.text });
    }
    if (
      event.type === 'transcriptUpdated' &&
      'freshFinal' in result &&
      result.freshFinal &&
      (event.payload.role === 'assistant' || !event.payload.inputId)
    ) {
      this.rememberWorkContext(runtime, event.payload.role, event.payload.text);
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

  private dispatchWorkTurn(runtime: Runtime, turn: { id: string; text: string }): boolean {
    const answer = workAnswer.exec(turn.text.trim());
    const intent = parseVoiceWorkIntent(turn.text);
    const confirmed = parseConfirmedVoiceIntent(turn.text) || spokenConfirmation(turn.text);
    if ((!intent && !answer && !confirmed) || runtime.ending || this.hasSecret(runtime, turn.text)) return false;
    if (!runtime.adapter?.workFeedback) return false;
    if (confirmed ? !this.confirmedActions : !answer && !this.workActions) return false;
    // The model still answers focus questions using the newly selected work context.
    const contextOnly = intent?.op !== 'focus';
    if (runtime.workActive) {
      this.publishWorkFeedback(runtime, { status: 'command', outcome: 'unavailable' });
      return contextOnly;
    }
    const lease = this.runtimeLease(runtime);
    const controller = new AbortController();
    const unlisten = lease.onRevoke(() => controller.abort());
    runtime.workActive = true;
    const run = async () => {
      if (confirmed) {
        runtime.workReadback = undefined;
        const result = await this.confirmedActions?.handle(lease, controller.signal, turn, {
          allowConfirmation: runtime.config.pluginId === 'pipecat' && runtime.config.profileId === 'modular',
        });
        if (!result) return;
        const exact = this.workDisplayText(runtime, result.message, 1500) === result.message;
        const readbackId = exact && result.status === 'confirmationRequired' ? randomUUID() : undefined;
        if (readbackId) runtime.workReadback = { id: readbackId, turnId: turn.id };
        this.publishWorkFeedback(runtime, {
          status: 'readback',
          message: exact ? result.message : 'Use Pi-Kit to review this work action.',
          ...(readbackId ? { readbackId } : {}),
        });
        return;
      }
      if (answer) {
        await this.answerWorkQuestion(runtime, answer, controller.signal);
        return;
      }
      if (!this.workActions) return;
      const result = await this.workActions.execute(lease, controller.signal, turn, intent?.op);
      if (result.status === 'instructionRequired') return;
      if (result.op === 'focus' && result.status === 'done') return;
      const title = result.title && this.workDisplayText(runtime, result.title, 200);
      const delivery = result.delivery?.status;
      const outcome =
        result.status === 'done' && delivery
          ? ({ queued: 'queued', visible: 'delivered', unknown: 'unknown', failed: 'unavailable' } as const)[delivery]
          : result.status;
      this.publishWorkFeedback(runtime, {
        status: 'command',
        outcome,
        ...(title ? { title } : {}),
      });
    };
    this.track(
      runtime,
      Promise.resolve()
        .then(run)
        .catch(() => {
          this.publishWorkFeedback(runtime, { status: 'command', outcome: 'unavailable' });
        })
        .finally(() => {
          runtime.workActive = false;
          unlisten();
        }),
    );
    return contextOnly;
  }

  private async answerWorkQuestion(runtime: Runtime, answer: RegExpExecArray, signal: AbortSignal): Promise<void> {
    const label = answer[1]?.toLowerCase();
    const number = label
      ? Number(label) || Math.max(englishQuestionNumbers.indexOf(label), germanQuestionNumbers.indexOf(label)) + 1
      : runtime.questions.size === 1
        ? runtime.questions.keys().next().value
        : undefined;
    const question = number && runtime.questions.get(number);
    if (!question || !this.agui) {
      this.publishWorkFeedback(runtime, {
        status: 'command',
        outcome: runtime.questions.size > 1 && !answer[1] ? 'ambiguous' : 'unavailable',
      });
      return;
    }
    const value = answer[2];
    if (value.length > 2000 || (question.answer.type === 'select' && !question.answer.options.includes(value))) {
      this.publishWorkFeedback(runtime, { status: 'command', outcome: 'unavailable' });
      return;
    }
    const assertAccess = () => {
      if (!this.ownsWorkResult(runtime, question)) throw new VoiceWriteRejected('stale');
    };
    const accepted = await this.agui.resumeTrackedWork({ ...question, value }, signal, assertAccess);
    if (accepted && number) runtime.questions.delete(number);
    this.publishWorkFeedback(runtime, { status: 'command', outcome: accepted ? 'answered' : 'unavailable' });
  }

  private routeWorkResult(result: TrackedWorkResult): void {
    for (const runtime of this.runtimes.values()) {
      if (
        !runtime.adapter?.workFeedback ||
        runtime.announcedWorkRuns.has(result.runId) ||
        !this.ownsWorkResult(runtime, result)
      )
        continue;
      if (runtime.announcedWorkRuns.size === 128) {
        const oldest = runtime.announcedWorkRuns.values().next().value;
        if (oldest) runtime.announcedWorkRuns.delete(oldest);
      }
      runtime.announcedWorkRuns.add(result.runId);
      const row = this.threads?.get(result.threadRef.threadId);
      const title = this.workDisplayText(runtime, row?.title || 'Work thread', 200) || 'Work thread';
      for (const [number, question] of runtime.questions) {
        if (question.requestId === result.requestId) runtime.questions.delete(number);
      }
      if (result.status === 'inputNeeded') {
        const questions = [];
        for (const question of result.questions) {
          const options = question.answer.type === 'select' ? question.answer.options : undefined;
          if (options?.some((value) => this.workDisplayText(runtime, value, 120) !== value)) continue;
          if (runtime.questions.size >= 12) break;
          const number = ++runtime.nextQuestion;
          runtime.questions.set(number, { ...result, ...question });
          questions.push({
            number,
            text: this.workDisplayText(runtime, question.text, 500),
            ...(options ? { options } : {}),
          });
        }
        if (questions.length)
          this.publishWorkFeedback(runtime, { status: result.status, threadRef: result.threadRef, title, questions });
      } else {
        this.publishWorkFeedback(runtime, {
          status: result.status,
          threadRef: result.threadRef,
          title,
          summary: this.workDisplayText(runtime, result.summary, 500),
        });
      }
    }
  }

  private ownsWorkResult(runtime: Runtime, result: TrackedWorkRunRef): boolean {
    try {
      this.assertRuntime(runtime);
      this.assertAudioRuntime(runtime);
      if (!this.deliveryHost?.ownsWorkTarget(result.threadRef)) return false;
      return !!this.workDelivery?.readVoiceSender(
        runtime.authority.session.voiceChatRef,
        result.requestId,
        ({ threadRef }) => {
          if (threadRef.instanceId !== result.threadRef.instanceId || threadRef.threadId !== result.threadRef.threadId)
            throw new VoiceWriteRejected('stale');
          return true;
        },
        runtime.authority.session,
      );
    } catch {
      return false;
    }
  }

  private publishWorkFeedback(runtime: Runtime, feedback: VoiceProfileWorkFeedback): void {
    try {
      this.assertRuntime(runtime);
      this.assertAudioRuntime(runtime);
      const parsed = VoiceProfileWorkFeedbackSchema.safeParse(feedback);
      if (parsed.success && !this.hasSecret(runtime, parsed.data)) {
        const context =
          parsed.data.status === 'completed'
            ? runtime.workContext.flatMap(({ role, text }) => {
                const safe = this.workDisplayText(runtime, text, 300);
                return safe && !this.hasSecret(runtime, safe) ? [{ role, text: safe }] : [];
              })
            : undefined;
        void runtime.adapter?.workFeedback?.(parsed.data, context).catch(() => undefined);
      }
    } catch {
      // Feedback is only admissible while the originating conversation owns the live surface.
    }
  }

  private rememberWorkContext(runtime: Runtime, role: 'user' | 'assistant', text: string): void {
    const safe = this.workDisplayText(runtime, text, 300);
    if (!safe || this.hasSecret(runtime, safe)) return;
    if (runtime.workContext.length === 4) runtime.workContext.shift();
    runtime.workContext.push({ role, text: safe });
  }

  private hasSecret(runtime: Runtime, value: unknown): boolean {
    return [...runtime.secrets].some((secret) => containsSecret(value, secret));
  }

  private workDisplayText(runtime: Runtime, text: string, maxLength: number): string {
    for (const secret of runtime.secrets) text = text.replaceAll(secret, '[redacted]');
    return redact(text, this.redaction?.extraPatterns()).slice(0, maxLength);
  }

  private beginCheckpoint(runtime: Runtime, writeId: string) {
    this.assertRuntime(runtime);
    if (runtime.checkpoint) throw new VoiceRecordConflict('ID_CONFLICT');
    this.records.admitCheckpoint(runtime.authority, writeId);
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const operation = { writeId, settled, release };
    runtime.checkpoint = operation;
    return (value: unknown) => {
      try {
        this.assertRuntime(runtime, true);
        const input = VoiceSavePluginStateParamsSchema.parse(value);
        if (input.writeId !== writeId) throw new VoiceRecordConflict('ID_CONFLICT');
        return this.saveState(runtime, input);
      } finally {
        if (runtime.checkpoint === operation) runtime.checkpoint = undefined;
        release();
      }
    };
  }

  private saveState(runtime: Runtime, input: z.infer<typeof VoiceSavePluginStateParamsSchema>) {
    this.assertRuntime(runtime, true);
    const plugin = this.plugins.get(runtime.config);
    if (!plugin?.stateFormats.includes(input.formatVersion)) throw new VoiceRecordConflict('STATE_INCOMPATIBLE');
    for (const secret of runtime.secrets)
      if (containsSecret(input.state, secret)) throw new VoiceRecordConflict('STATE_INCOMPATIBLE');
    return VoiceSavePluginStateResultSchema.parse(this.records.saveCheckpoint(runtime.authority, input));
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

  private confirmedHistory(ref: VoiceChatRef, page: HistoryPage): HistoryPage {
    const pending = this.inputs.unconfirmedMessages(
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

  private async readWork(runtime: Runtime, value: Parameters<VoiceLiveHost['readWork']>[0]) {
    const call = VoiceProfileWorkReadCallSchema.parse(value);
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
    assertCurrent();
    if (hasSecret(call)) return () => failure('INVALID_ARGUMENT');
    const stop = new AbortController();
    const unlisten = this.subscribeRevocation(runtime, () => stop.abort());
    const { session, surfaceId } = runtime.authority;
    let assertPeer: (() => void) | undefined;
    try {
      const reply = await this.routing.execute(call, {
        source: session.voiceChatRef,
        principalId: `voice:${session.sessionId}`,
        connectionId: JSON.stringify([surfaceId, session.sessionId, session.generation]),
        allowRemote: true,
        assertCurrent,
        remote: (owner, request) => {
          assertPeer = this.routingPeer.pinOwner(owner);
          // Leave time for the correlated failure to reach the profile's five-second deadline.
          return this.routingPeer.read(
            owner,
            VoiceRoutingPeerCallSchema.parse(request),
            () => {
              assertCurrent();
              assertPeer?.();
            },
            stop.signal,
            3500,
          );
        },
      });
      assertCurrent();
      return () => {
        assertCurrent();
        try {
          assertPeer?.();
        } catch {
          return failure('ACCESS_DENIED');
        }
        return hasSecret(reply) ? failure('INSTANCE_UNAVAILABLE') : VoiceProfileWorkReadReplySchema.parse(reply);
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
    const owner = this.references.getChatOwner(runtime.authority.session.voiceChatRef.voiceChatId);
    const account = owner && this.references.getReferences(owner)[slot];
    if (!owner || !account) throw new LiveRuntimeError('PLUGIN_UNAVAILABLE');
    if (runtime.secrets.size >= 64) throw new LiveRuntimeError('PLUGIN_UNAVAILABLE');
    const value = await this.secrets.readVoiceCredentialVersion(account);
    this.assertRuntime(runtime);
    if (
      this.references.getChatOwner(runtime.authority.session.voiceChatRef.voiceChatId) !== owner ||
      this.references.getReferences(owner)[slot] !== account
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
    const config = this.localConfig(runtime.authority.session.voiceChatRef);
    if (fixedVoiceConfigHash(config) !== runtime.authority.fixedConfigHash) throw new VoiceWriteRejected('stale');
    this.sessions.assertCurrent(runtime.authority, ending);
  }

  private assertAudioRuntime(runtime: Runtime): void {
    this.assertRuntimeSurface(runtime, false);
    if (
      runtime.authority.session.voiceChatRef.instanceId !== this.projects.instanceId ||
      !this.sessions.assertCurrentAudio(runtime.authority)
    )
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

  private localConfig(ref: VoiceChatRef) {
    const chat = this.chats.get(ref);
    const config = this.chats.getConfig(ref);
    if (!chat || !config || !this.projects.listWorkspaces().some(({ cwd }) => cwd === chat.projectRef.cwd))
      throw new HistoryError('ACCESS_DENIED');
    return config;
  }
  private requireReady(): void {
    if (!this.ready) throw new ServiceUnavailableException('Live voice is unavailable.');
  }

  private maintain(): void {
    if (!this.ready) return;
    this.sessions.maintain();
    this.reconcile();
    for (const reservation of this.reservations.values()) {
      try {
        this.advanceAdmission(reservation);
      } catch {
        this.abandonAdmission(reservation);
      }
    }
  }

  private reconcile(): void {
    for (const runtime of this.runtimes.values()) {
      if (runtime.fenced) continue;
      const row = this.sessions.snapshot(runtime.authority.session);
      if (row.status.state === 'ended' || row.status.state === 'failed') this.fence(runtime);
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
          this.flush(runtime).catch(() => {
            if (!runtime.fenced) this.endRuntime(runtime, 'failure');
          }),
        );
      }
    }
  }
  private endRuntime(runtime: Runtime, reason: 'chatSwitch' | 'connectionLost' | 'failure') {
    if (reason === 'failure') this.latchEndingFailure(runtime);
    const row = this.sessions.snapshot(runtime.authority.session);
    if (!row.end)
      this.sessions.end(runtime.authority.session, runtime.surface.surfaceId, { endId: randomUUID(), reason });
    this.reconcile();
  }
  private latchEndingFailure(runtime: Runtime): void {
    const end = this.sessions.snapshot(runtime.authority.session).end;
    if (end && end.reason !== 'failure' && end.reason !== 'connectionLost') runtime.endingProducerFailed = true;
  }
  private async flush(runtime: Runtime): Promise<void> {
    // A flush cannot claim a final prefix while admitted producer calls can still emit new events.
    await Promise.allSettled([...runtime.pending]);
    if (runtime.checkpoint) await runtime.checkpoint.settled;
    this.assertRuntime(runtime, true);
    if (!runtime.adapter || !runtime.flushWriteId) return;
    const row = this.sessions.snapshot(runtime.authority.session);
    if (!row.end) return;
    const previous = this.states.load(
      runtime.authority.session.voiceChatRef,
      runtime.authority,
      this.plugins.get(runtime.config)!.stateFormats,
    );
    const historyHead = this.historyRecords.head(runtime.authority.session.voiceChatRef);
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
    const receipt = this.saveState(runtime, result.checkpoint);
    if (
      result.finish.finalStateRevision !== receipt.revision ||
      result.finish.throughHistorySeq !== receipt.throughHistorySeq
    )
      throw new VoiceRecordConflict('ID_CONFLICT');
    if (!runtime.endingProducerFailed) this.sessions.finish(runtime.authority, result.finish);
    this.reconcile();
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
  private fence(runtime: Runtime): void {
    if (runtime.fenced) return;
    runtime.fenced = true;
    this.revoke(runtime);
    runtime.secrets.clear();
    runtime.checkpoint?.release();
    this.records.sessionClosed(runtime.authority);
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
    this.surfaces.stop();
    if (this.timer) clearInterval(this.timer);
    for (const reservation of this.reservations.values()) this.abandonAdmission(reservation);
    const runtimes = [...this.runtimes.values()];
    for (const runtime of runtimes) this.endRuntime(runtime, 'connectionLost');
    const deadline = Math.max(
      Date.now(),
      ...runtimes.map((runtime) => this.sessions.snapshot(runtime.authority.session).end?.deadline ?? Date.now()),
    );
    while (Date.now() < deadline && runtimes.some((runtime) => !runtime.fenced)) {
      this.sessions.maintain();
      this.reconcile();
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    }
    this.sessions.maintain();
    this.reconcile();
    for (const runtime of runtimes) if (!runtime.fenced) this.fence(runtime);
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
