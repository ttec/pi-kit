import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  VOICE_AUDIO_LIMITS,
  VOICE_PROFILE_LIMITS,
  VoiceAudioConnectionSchema,
  VoiceAudioHandshakeSchema,
  VoiceSidecarAudioBindingSchema,
  VoiceSidecarAudioControlSchema,
  VoiceSidecarPairedConnectionSchema,
  VoiceSidecarPairingHandshakeSchema,
  VoiceSidecarProfileBindingSchema,
  type SessionRef,
  type VoiceAudioConnection,
  type VoiceSidecarProfileBinding,
  type VoiceAudioHandshake,
  type VoiceSidecarAudioBinding,
  type VoiceSidecarPairedConnection,
} from '@pi-kit/protocol';
import { AudioCredit, AudioSocket, audioText, connectSidecarSocket } from './audio-socket';

const {
  profile,
  grantBytes,
  firstControlBytes,
  firstControlDeadlineMs,
  maxFrameBytes,
  pairingProof,
  sidecarAudio,
  streamControl,
} = VOICE_AUDIO_LIMITS;

function reply(socket: AudioSocket, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const lifetime = AbortSignal.any([socket.signal, signal]);
    const stop = () => {
      socket.listen(undefined);
      reject(new Error('Sidecar acknowledgement unavailable.'));
    };
    if (lifetime.aborted) return stop();
    lifetime.addEventListener('abort', stop, { once: true });
    socket.listen((raw, binary) => {
      const value = audioText(raw, binary);
      lifetime.removeEventListener('abort', stop);
      socket.listen(undefined);
      resolve(value);
    });
  });
}

function waitForAttempt(write: Promise<void>, attempt: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(attempt.reason);
    if (attempt.aborted) abort();
    else attempt.addEventListener('abort', abort, { once: true });
    // The shared writer still owns the operation after this exact admission settles.
    void write.then(
      () => {
        attempt.removeEventListener('abort', abort);
        resolve();
      },
      (error: unknown) => {
        attempt.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

type SidecarBinding = VoiceSidecarAudioBinding | VoiceSidecarProfileBinding;
const bindingId = (binding: SidecarBinding) =>
  'audio' in binding ? binding.audio.connectionId : binding.profileConnectionId;

export class PairedAudioSidecar {
  private readonly replies = new AudioCredit(streamControl.messageBurst, streamControl.messagesPerSecond);
  private readonly writes = new AudioCredit(streamControl.messageBurst, streamControl.messagesPerSecond);
  private writing: Promise<void> = Promise.resolve();
  private queued = 0;
  private readonly acknowledgements = new Map<string, { binding: SidecarBinding; accept(): void }>();
  private readonly retiredBindings = new Map<string, SidecarBinding>();
  private bindingCount = 0;

  static async pair(endpoint: string, processStartId: string, code: string, signal: AbortSignal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(firstControlDeadlineMs)]);
    const socket = await connectSidecarSocket(endpoint, firstControlBytes, deadline, (response, websocketKey) => {
      const received = response.headersDistinct[pairingProof.header];
      if (received?.length !== 1 || !/^[a-f0-9]{64}$/.test(received[0])) return false;
      const expected = createHmac('sha256', Buffer.from(code, 'hex'))
        .update([pairingProof.domain, endpoint, processStartId, websocketKey].join('\n'), 'utf8')
        .digest();
      return timingSafeEqual(expected, Buffer.from(received[0], 'hex'));
    });
    try {
      deadline.throwIfAborted();
      const handshake = VoiceSidecarPairingHandshakeSchema.parse({ kind: 'redeemPairingCode', processStartId, code });
      const [value] = await Promise.all([
        reply(socket, deadline),
        socket.write([JSON.stringify(handshake)], () => deadline.throwIfAborted()),
      ]);
      deadline.throwIfAborted();
      const paired = VoiceSidecarPairedConnectionSchema.parse(value);
      if (paired.endpoint !== endpoint || paired.processStartId !== processStartId)
        throw new Error('Sidecar identity mismatch.');
      socket.assertCurrent();
      deadline.throwIfAborted();
      socket.monitorControl();
      return new PairedAudioSidecar(socket, paired);
    } catch (error) {
      socket.close();
      await socket.closed;
      throw error;
    }
  }

  private constructor(
    private readonly control: AudioSocket,
    readonly paired: VoiceSidecarPairedConnection,
  ) {
    control.listen((raw, binary) => {
      if (!this.replies.spend(1)) throw new Error('Sidecar control rate exceeded.');
      const value = audioText(raw, binary);
      const audio = VoiceSidecarAudioBindingSchema.safeParse(value);
      const ack = audio.success ? audio.data : VoiceSidecarProfileBindingSchema.parse(value);
      const id = bindingId(ack);
      const pending = this.acknowledgements.get(id);
      const expected = pending?.binding ?? this.retiredBindings.get(id);
      if (!expected || !isDeepStrictEqual(ack, expected)) throw new Error('Unexpected sidecar audio acknowledgement.');
      if (pending) pending.accept();
      else this.retiredBindings.delete(id);
    });
  }

  get signal() {
    return this.control.signal;
  }

  get closed() {
    return this.control.closed.then(() => this.writing);
  }

  handoff(): void {
    this.control.handoff();
  }

  assertCurrent() {
    this.control.assertCurrent();
  }

  async openAudio(
    audio: VoiceAudioConnection,
    handshake: VoiceAudioHandshake,
    signal: AbortSignal,
    current: () => void,
    bindingSent: () => void,
  ) {
    const deadline = AbortSignal.timeout(sidecarAudio.pendingLifetimeMs);
    const preparation = AbortSignal.any([signal, deadline, this.signal]);
    let acknowledgement: Promise<void> | undefined;
    const binding = VoiceSidecarAudioBindingSchema.parse({ paired: this.paired, audio });
    const command = VoiceSidecarAudioControlSchema.parse({ kind: 'bindAudio', binding, handshake });
    const write = this.sendControl(
      command,
      () => {
        current();
        preparation.throwIfAborted();
        if (this.bindingCount >= sidecarAudio.identitiesPerProcess)
          throw new Error('Sidecar identity capacity exhausted.');
        this.bindingCount++;
        acknowledgement = this.expectBinding(binding, preparation);
        void acknowledgement.catch(() => undefined);
        bindingSent();
      },
      preparation,
    );
    await waitForAttempt(write, preparation);
    await acknowledgement;

    current();
    preparation.throwIfAborted();
    const endpoint = this.paired.endpoint.replace(/\/control$/, '/audio');
    const socket = await connectSidecarSocket(endpoint, maxFrameBytes, preparation);
    try {
      preparation.throwIfAborted();
      current();
      const [value] = await Promise.all([
        reply(socket, preparation),
        socket.write([JSON.stringify(handshake)], () => {
          preparation.throwIfAborted();
          current();
        }),
      ]);
      preparation.throwIfAborted();
      if (!isDeepStrictEqual(VoiceAudioConnectionSchema.parse(value), audio))
        throw new Error('Sidecar audio connection mismatch.');
      current();
      preparation.throwIfAborted();
      socket.assertCurrent();
      return socket;
    } catch (error) {
      socket.close();
      await socket.closed;
      throw error;
    }
  }

  async openProfile(session: SessionRef, signal: AbortSignal, current: () => void): Promise<AudioSocket> {
    const profileConnectionId = randomUUID();
    const grant = randomBytes(grantBytes).toString('hex');
    const binding = VoiceSidecarProfileBindingSchema.parse({ paired: this.paired, session, profileConnectionId });
    const handshake = VoiceAudioHandshakeSchema.parse({ kind: 'redeemAudioGrant', grant });
    const preparation = AbortSignal.any([signal, this.signal, AbortSignal.timeout(sidecarAudio.pendingLifetimeMs)]);
    let acknowledgement: Promise<void> | undefined;
    let announced = false;
    let socket: AudioSocket | undefined;
    try {
      const write = this.sendControl(
        { kind: 'bindProfile', binding, handshake },
        () => {
          current();
          if (this.bindingCount >= sidecarAudio.identitiesPerProcess)
            throw new Error('Sidecar identity capacity exhausted.');
          this.bindingCount++;
          announced = true;
          acknowledgement = this.expectBinding(binding, preparation);
          void acknowledgement.catch(() => undefined);
        },
        preparation,
      );
      await waitForAttempt(write, preparation);
      await acknowledgement;
      current();
      preparation.throwIfAborted();
      const endpoint = this.paired.endpoint.replace(/\/control$/, '/profile/' + profileConnectionId);
      const maxPayload = VOICE_PROFILE_LIMITS.frameBytes;
      socket = await connectSidecarSocket(
        endpoint,
        maxPayload,
        preparation,
        (response, nonce) => {
          const proof = response.headersDistinct[profile.proofHeader];
          if (proof?.length !== 1 || !/^[a-f0-9]{64}$/.test(proof[0])) return false;
          const expected = createHmac('sha256', Buffer.from(grant, 'hex'))
            .update([profile.proofDomain, endpoint, this.paired.backendConnectionId, nonce].join('\n'), 'utf8')
            .digest();
          return timingSafeEqual(expected, Buffer.from(proof[0], 'hex'));
        },
        maxPayload + 256,
      );
      const retire = () => {
        if (!this.signal.aborted)
          void this.sendControl({ kind: 'retireProfile', profileConnectionId }).catch(() => this.close());
      };
      socket.signal.addEventListener('abort', retire, { once: true });
      announced = false;
      const [value] = await Promise.all([
        reply(socket, preparation),
        socket.write([JSON.stringify(handshake)], current),
      ]);
      if (!isDeepStrictEqual(VoiceSidecarProfileBindingSchema.parse(value), binding))
        throw new Error('Sidecar profile identity mismatch.');
      preparation.throwIfAborted();
      current();
      socket.assertCurrent();
      return socket;
    } catch (error) {
      socket?.close();
      if (announced && !this.signal.aborted)
        void this.sendControl({ kind: 'retireProfile', profileConnectionId }).catch(() => this.close());
      throw error;
    }
  }

  retire(connectionId: string): void {
    if (!this.signal.aborted) void this.sendControl({ kind: 'retireAudio', connectionId }).catch(() => this.close());
  }

  private expectBinding(binding: SidecarBinding, deadline: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const signal = AbortSignal.any([deadline, this.signal]);
      const connectionId = bindingId(binding);
      const fail = () => {
        if (this.acknowledgements.delete(connectionId) && !this.signal.aborted)
          this.retiredBindings.set(connectionId, binding);
        reject(new Error('Sidecar acknowledgement unavailable.'));
      };
      if (signal.aborted) return fail();
      signal.addEventListener('abort', fail, { once: true });
      this.acknowledgements.set(connectionId, {
        binding,
        accept: () => {
          this.acknowledgements.delete(connectionId);
          signal.removeEventListener('abort', fail);
          resolve();
        },
      });
    });
  }

  private async sendControl(command: unknown, beforeWrite?: () => void, attempt?: AbortSignal): Promise<void> {
    this.assertCurrent();
    const checked = VoiceSidecarAudioControlSchema.parse(command);
    // Reserve room to retire every already-sent admission when new binds fill the queue.
    const capacity = sidecarAudio.concurrentConnections * (checked.kind.startsWith('retire') ? 2 : 1);
    if (this.queued >= capacity) throw new Error('Sidecar control limit exceeded.');
    const message = JSON.stringify(checked);
    this.queued++;
    const write = this.writing.then(async () => {
      const signal = attempt ? AbortSignal.any([this.signal, attempt]) : this.signal;
      signal.throwIfAborted();
      while (!this.writes.spend(1)) await delay(50, undefined, { signal });
      signal.throwIfAborted();
      beforeWrite?.();
      await this.control.write([message]);
    });
    this.writing = write.catch(() => undefined).finally(() => this.queued--);
    return write;
  }

  close() {
    this.control.close();
  }
}
