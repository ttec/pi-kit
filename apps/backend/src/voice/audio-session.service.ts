import {
  ConflictException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Request } from 'express';
import { WebSocketServer } from 'ws';
import type { z } from 'zod';
import {
  VOICE_AUDIO_API_PATH,
  VOICE_AUDIO_STREAM_PATH,
  VOICE_AUDIO_LIMITS,
  VoiceAudioConnectionSchema,
  VoiceAudioGrantBindingSchema,
  VoiceAudioGrantResultSchema,
  VoiceAudioHandshakeSchema,
  type SessionRef,
  type VoiceAudioConnection,
  type VoiceAudioGrantBinding,
  type VoiceAudioPairRequestSchema,
  type VoiceAudioGrantRequestSchema,
  type VoiceAudioInterruptRequestSchema,
} from '@pi-kit/protocol';
import type { BearerTokenGuard } from '../app/auth.guard';
import { authenticatedRequest } from '../app/authenticated-request';
import type { BackendConfig } from '../app/config';
import { CONFIG } from '../app/config.token';
import { sameVoiceSession } from '../db/voice-conversation-records';
import { DesktopBridge } from '../desktop/desktop-bridge';
import { VoiceLiveService, type VoiceRuntimeLease } from './voice-live.service';
import { AudioRelay } from './audio-relay';
import { PairedAudioSidecar } from './audio-sidecar';
import { AudioSocket, audioText, boundedWebSocket } from './audio-socket';
import { requireDesktopEndpoint } from './audio-transport-auth';

const { firstControlBytes, firstControlDeadlineMs, grantBytes, grantLifetimeMs, sidecarAudio } = VOICE_AUDIO_LIMITS;
const newSecret = () => randomBytes(grantBytes).toString('hex');
const unavailable = () => new ServiceUnavailableException('PLUGIN_UNAVAILABLE');

interface Grant {
  binding: VoiceAudioGrantBinding;
  lease: VoiceRuntimeLease;
  paired: PairedAudioSidecar;
  deadline: number;
  revoke(): void;
}

interface Admission {
  connection: VoiceAudioConnection;
  lease: VoiceRuntimeLease;
  paired: PairedAudioSidecar;
  relay?: AudioRelay;
  close(): void;
}

@Injectable()
export class AudioSessionService implements OnModuleInit, OnModuleDestroy {
  private readonly shutdown = new AbortController();
  private readonly pendingUpgrades = new Set<AudioSocket>();
  private readonly grants = new Map<string, Grant>();
  private readonly active = new Map<string, Admission>();
  private readonly owned = new Set<Promise<unknown>>();
  private readonly desktopLost = () => this.stop();
  private paired?: PairedAudioSidecar;
  private pairing = false;
  private detach?: () => void;

  constructor(
    @Inject(CONFIG) private readonly config: BackendConfig,
    private readonly live: VoiceLiveService,
    private readonly desktop: DesktopBridge,
  ) {}

  onModuleInit(): void {
    if (this.desktop.available) process.on('disconnect', this.desktopLost);
  }

  /** The ordinary Nest guard does not see HTTP upgrades. Authenticate this exact physical route here. */
  attach(server: Server, guard: BearerTokenGuard): void {
    if (this.detach) throw new Error('Audio listener already attached.');
    const upgrades = new WebSocketServer({
      ...boundedWebSocket,
      noServer: true,
      clientTracking: false,
      maxPayload: firstControlBytes,
    });
    const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (request.url !== VOICE_AUDIO_STREAM_PATH || !(socket instanceof Socket)) {
        socket.destroy();
        return;
      }
      let origin: string;
      let principalId: string;
      try {
        if (request.method !== 'GET' || !this.desktop.available) throw new UnauthorizedException();
        origin = requireDesktopEndpoint(request, this.config, VOICE_AUDIO_STREAM_PATH);
        principalId = guard.verifyBearer(request.headers.authorization);
      } catch {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      if (this.shutdown.signal.aborted || this.pendingUpgrades.size >= sidecarAudio.concurrentConnections) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      upgrades.handleUpgrade(request, socket, head, (ws) => {
        const physical = new AudioSocket(ws, socket);
        this.track(physical.closed);
        this.acceptFirst(physical, origin, principalId);
      });
    };
    server.on('upgrade', upgrade);
    this.detach = () => {
      server.off('upgrade', upgrade);
      upgrades.close();
    };
  }

  pair(request: Request, input: z.infer<typeof VoiceAudioPairRequestSchema>) {
    const { context } = this.owner(request, 'pair');
    if (this.pairing || this.paired || this.shutdown.signal.aborted) throw unavailable();
    const signal = AbortSignal.any([context.signal, this.shutdown.signal]);
    this.pairing = true;
    const preparation = this.establishPair(input, signal, context.assertCurrent);
    this.track(preparation);
    return preparation;
  }

  private async establishPair(
    input: z.infer<typeof VoiceAudioPairRequestSchema>,
    signal: AbortSignal,
    current: () => void,
  ) {
    let paired: PairedAudioSidecar | undefined;
    try {
      paired = await PairedAudioSidecar.pair(input.endpoint, input.processStartId, input.code, signal);
      this.track(paired.closed);
      current();
      signal.throwIfAborted();
      if (!this.desktop.available) throw unavailable();
      paired.assertCurrent();
      const accepted = paired;
      this.paired = accepted;
      accepted.signal.addEventListener('abort', () => this.retirePair(accepted), { once: true });
      accepted.handoff();
      return accepted.paired;
    } catch {
      paired?.close();
      throw unavailable();
    } finally {
      this.pairing = false;
    }
  }

  grant(request: Request, input: z.infer<typeof VoiceAudioGrantRequestSchema>) {
    const { origin, principalId } = this.owner(request, 'grant');
    const lease = this.lease(request, input.handle, input.session);
    const paired = this.paired;
    if (!paired || this.shutdown.signal.aborted || this.grants.size >= sidecarAudio.concurrentConnections)
      throw unavailable();
    try {
      paired.assertCurrent();
    } catch {
      paired.close();
      throw unavailable();
    }
    if (lease.principalId !== principalId) throw new UnauthorizedException();

    const grant = newSecret();
    const issuedAtMs = Date.now();
    const binding = VoiceAudioGrantBindingSchema.parse({
      session: lease.session,
      principalId,
      surfaceId: lease.surfaceId,
      endpoint: this.endpoint(),
      origin,
      negotiation: input.negotiation,
      issuedAtMs,
      expiresAtMs: issuedAtMs + grantLifetimeMs,
    });
    const deadline = performance.now() + grantLifetimeMs;
    const revoke = () => {
      if (!this.grants.delete(grant)) return;
      clearTimeout(timer);
      unsubscribe();
    };
    const unsubscribe = lease.onRevoke(revoke);
    const timer = setTimeout(revoke, grantLifetimeMs);
    timer.unref();
    this.grants.set(grant, { binding, lease, paired, deadline, revoke });
    return VoiceAudioGrantResultSchema.parse({
      grant,
      endpoint: binding.endpoint,
      negotiation: binding.negotiation,
      expiresAtMs: binding.expiresAtMs,
    });
  }

  isPaired(): boolean {
    try {
      this.paired?.assertCurrent();
      return this.desktop.available && this.paired !== undefined;
    } catch {
      return false;
    }
  }

  async connectProfile(session: SessionRef, signal: AbortSignal, current: () => void): Promise<AudioSocket> {
    const paired = this.paired;
    if (!paired || !this.desktop.available) throw unavailable();
    const assertPair = () => {
      if (this.paired !== paired || !this.desktop.available) throw unavailable();
      current();
    };
    const lifetime = AbortSignal.any([signal, paired.signal, this.shutdown.signal]);
    const socket = await paired.openProfile(session, lifetime, assertPair);
    this.track(socket.closed);
    try {
      lifetime.throwIfAborted();
      assertPair();
      socket.handoff();
      lifetime.addEventListener('abort', () => socket.close(), { once: true });
      return socket;
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  interruptProfile(session: SessionRef): void {
    const admission = this.active.get(session.sessionId);
    if (admission?.relay && sameVoiceSession(admission.connection.session, session))
      admission.relay.interruptPlayback();
  }

  interrupt(request: Request, input: z.infer<typeof VoiceAudioInterruptRequestSchema>) {
    this.owner(request, 'interrupt');
    const lease = this.lease(request, input.handle, input.session);
    const active = this.active.get(lease.session.sessionId);
    if (
      !active?.relay ||
      active.connection.connectionId !== input.connectionId ||
      active.lease.surfaceId !== lease.surfaceId ||
      active.lease.principalId !== lease.principalId ||
      !sameVoiceSession(active.lease.session, lease.session)
    )
      throw new ConflictException('Audio connection is unavailable.');
    try {
      return { streamEpoch: active.relay.interruptPlayback() };
    } catch {
      throw new ConflictException('Playback is unavailable.');
    }
  }

  private owner(request: Request, operation: 'pair' | 'grant' | 'interrupt') {
    if (!this.desktop.available) throw new UnauthorizedException('Desktop host control is required.');
    const origin = requireDesktopEndpoint(request, this.config, `${VOICE_AUDIO_API_PATH}/${operation}`);
    const context = authenticatedRequest(request);
    if (context.identity.kind !== 'owner') throw new UnauthorizedException('Local owner control is required.');
    return { origin, principalId: context.identity.epoch, context };
  }

  private endpoint(): string {
    return `ws://${this.config.host}:${this.config.port}${VOICE_AUDIO_STREAM_PATH}`;
  }

  private lease(request: Request, handle: string, session: SessionRef): VoiceRuntimeLease {
    try {
      return this.live.leaseLocalRuntime(request, handle, session);
    } catch (error) {
      if (error instanceof UnauthorizedException || error instanceof ServiceUnavailableException) throw error;
      throw new ConflictException('The live voice session is unavailable.');
    }
  }

  private acceptFirst(socket: AudioSocket, origin: string, principalId: string): void {
    const deadline = performance.now() + firstControlDeadlineMs;
    const timer = setTimeout(() => socket.close(), firstControlDeadlineMs);
    timer.unref();
    this.pendingUpgrades.add(socket);
    const release = () => {
      this.pendingUpgrades.delete(socket);
      clearTimeout(timer);
    };
    socket.signal.addEventListener('abort', release, { once: true });
    socket.listen((raw, binary) => {
      if (!this.desktop.available || this.shutdown.signal.aborted) throw new Error('Desktop host is unavailable.');
      if (performance.now() >= deadline) throw new Error('Audio handshake timed out.');
      socket.listen(undefined);
      const { grant } = VoiceAudioHandshakeSchema.parse(audioText(raw, binary, firstControlBytes));
      let issued = this.grants.get(grant);
      const now = Date.now();
      if (issued && (issued.deadline <= performance.now() || issued.binding.expiresAtMs <= now)) {
        issued.revoke();
        issued = undefined;
      }
      if (
        !issued ||
        issued.binding.issuedAtMs > now ||
        issued.binding.principalId !== principalId ||
        issued.binding.origin !== origin ||
        issued.binding.endpoint !== this.endpoint() ||
        this.paired !== issued.paired ||
        this.active.size >= sidecarAudio.concurrentConnections ||
        this.active.has(issued.binding.session.sessionId)
      ) {
        throw new Error('Audio grant is unavailable.');
      }
      issued.lease.assertCurrent();
      issued.paired.assertCurrent();
      issued.revoke();
      release();
      this.startAdmission(socket, issued);
    });
  }

  private startAdmission(desktop: AudioSocket, issued: Grant): void {
    const { lease, paired, binding } = issued;
    const { session, negotiation } = binding;
    const connection = VoiceAudioConnectionSchema.parse({
      session,
      negotiation,
      connectionId: randomUUID(),
      ...(negotiation.directions !== 'playback' ? { captureEpoch: 0 } : {}),
      ...(negotiation.directions !== 'capture' ? { playbackEpoch: 0 } : {}),
    });
    const lifetime = new AbortController();
    let bindingSent = false;
    let sidecarTerminal = false;
    let sidecar: AudioSocket | undefined;
    const close = () => {
      if (lifetime.signal.aborted) return;
      admission.relay?.stop();
      lifetime.abort();
      if (this.active.get(session.sessionId) === admission) this.active.delete(session.sessionId);
      unsubscribe();
      desktop.close();
      sidecar?.close();
      if (bindingSent) paired.retire(connection.connectionId);
    };
    const assertAdmission = () => {
      this.shutdown.signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (!this.desktop.available || this.paired !== paired || this.active.get(session.sessionId) !== admission)
        throw new Error('Audio admission is unavailable.');
      lease.assertCurrent();
      paired.assertCurrent();
      desktop.assertCurrent();
    };
    const current = () => {
      assertAdmission();
      sidecar?.assertCurrent();
    };
    const sidecarWriteCurrent = () => {
      current();
      if (sidecarTerminal) throw new Error('Sidecar audio delivery has ended.');
    };
    const desktopWriteCurrent = () => {
      if (sidecarTerminal) assertAdmission();
      else current();
    };
    const claimSidecarTerminal = () => {
      current();
      sidecarTerminal = true;
    };
    const admission: Admission = { connection, lease, paired, close };
    const unsubscribe = lease.onRevoke(close);
    this.active.set(session.sessionId, admission);
    desktop.signal.addEventListener('abort', close, { once: true });
    const preparation = (async () => {
      sidecar = await paired.openAudio(
        connection,
        { kind: 'redeemAudioGrant', grant: newSecret() },
        lifetime.signal,
        current,
        () => {
          bindingSent = true;
        },
      );
      this.track(sidecar.closed);
      try {
        current();
        sidecar.signal.addEventListener(
          'abort',
          () => {
            if (!sidecarTerminal) close();
          },
          { once: true },
        );
        sidecar.handoff();
      } catch (error) {
        sidecar.close();
        throw error;
      }
      const acknowledge = desktop.write([JSON.stringify(connection)], desktopWriteCurrent);
      const relay = new AudioRelay(
        connection,
        desktop,
        sidecar,
        current,
        close,
        sidecarWriteCurrent,
        desktopWriteCurrent,
        claimSidecarTerminal,
        acknowledge,
      );
      admission.relay = relay;
      relay.listen();
      await acknowledge;
    })().catch(close);
    this.track(preparation);
  }

  private retirePair(paired: PairedAudioSidecar): void {
    if (this.paired === paired) this.paired = undefined;
    for (const grant of this.grants.values()) if (grant.paired === paired) grant.revoke();
    for (const admission of this.active.values()) if (admission.paired === paired) admission.close();
  }

  private track(work: Promise<unknown>): void {
    this.owned.add(work);
    const remove = () => {
      this.owned.delete(work);
    };
    void work.then(remove, remove);
  }

  private stop(): void {
    if (this.shutdown.signal.aborted) return;
    this.shutdown.abort();
    this.detach?.();
    this.paired?.close();
    for (const socket of this.pendingUpgrades) socket.close();
    for (const grant of this.grants.values()) grant.revoke();
    for (const admission of this.active.values()) admission.close();
  }

  async onModuleDestroy(): Promise<void> {
    process.off('disconnect', this.desktopLost);
    this.stop();
    while (this.owned.size) await Promise.allSettled([...this.owned]);
  }
}
