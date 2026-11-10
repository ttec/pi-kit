import { audioSessionGrant, audioSessionInterrupt, type TypedClient } from '@pi-kit/api';
import {
  VOICE_AUDIO_FORMAT_VERSION,
  VOICE_AUDIO_FRAMING_VERSION,
  VOICE_AUDIO_LIMITS,
  VOICE_AUDIO_STREAM_PATH,
  VoiceAudioConnectionSchema,
  VoiceAudioGrantResultSchema,
  VoiceAudioInterruptResultSchema,
  VoiceAudioStreamControlSchema,
  type SessionRef,
  type VoiceAudioConnection,
  type VoiceAudioNegotiation,
  type VoiceAudioStreamControl,
} from '@pi-kit/protocol';
import { sameSession } from '../voice-control-requests';
import type { ConnectVoiceAudio, VoiceAudioTransport, VoiceAudioTransportEvents } from './voice-audio-transport';

const { firstControlBytes, firstControlDeadlineMs, maxFrameBytes, streamControl } = VOICE_AUDIO_LIMITS;
const writeDeadlineMs = 1000;
const drainPollMs = 4;
const encoder = new TextEncoder();

const duplex: VoiceAudioNegotiation = {
  framingVersion: VOICE_AUDIO_FRAMING_VERSION,
  directions: 'duplex',
  format: {
    formatVersion: VOICE_AUDIO_FORMAT_VERSION,
    codec: 'pcm16le',
    sampleRateHz: VOICE_AUDIO_LIMITS.ratePerDirection.samplesPerSecond,
    channels: 1,
    captureBlockSamples: VOICE_AUDIO_LIMITS.captureBlockSamples,
    playbackMaxSamples: 2400,
  },
};

interface DesktopVoiceAudioScope {
  /** The application's generated client, authenticated by Electron main. */
  client: TypedClient;
  /** Resolve the current desktop backend origin via the trusted preload. */
  backendUrl(): Promise<string>;
  /** The in-memory handle from the same live surface that owns the session. */
  surfaceHandle: string;
}

function audioEndpoint(backendUrl: string): string {
  const url = new URL(backendUrl);
  if (url.origin !== backendUrl || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port)
    throw new Error('The local desktop audio endpoint is unavailable.');
  return 'ws://' + url.host + VOICE_AUDIO_STREAM_PATH;
}

/** Each connection attempt, including a reconnect, obtains a new one-use grant. */
export function createDesktopVoiceAudioConnector({
  client,
  backendUrl,
  surfaceHandle,
}: DesktopVoiceAudioScope): ConnectVoiceAudio {
  return async (session, signal) => {
    signal.throwIfAborted();
    const endpoint = audioEndpoint(await backendUrl());
    const admission = AbortSignal.any([signal, AbortSignal.timeout(firstControlDeadlineMs)]);
    admission.throwIfAborted();
    const scope = { handle: surfaceHandle, session };
    const result = await audioSessionGrant({ client, body: { ...scope, negotiation: duplex }, signal: admission });
    admission.throwIfAborted();
    const issued = VoiceAudioGrantResultSchema.safeParse(result.data);
    if (
      !result.response?.ok ||
      !issued.success ||
      issued.data.endpoint !== endpoint ||
      issued.data.negotiation.directions !== duplex.directions ||
      issued.data.expiresAtMs <= Date.now()
    ) {
      throw new Error('The desktop audio grant was unavailable.');
    }

    const { socket, connection } = await redeem(endpoint, issued.data.grant, session, admission);
    if (signal.aborted) {
      socket.close();
      signal.throwIfAborted();
    }
    const connectionId = connection.connectionId;
    return new DesktopVoiceAudioTransport(socket, connection, async (interruptSignal) => {
      const reply = await audioSessionInterrupt({ client, body: { ...scope, connectionId }, signal: interruptSignal });
      interruptSignal.throwIfAborted();
      if (!reply.response?.ok || !VoiceAudioInterruptResultSchema.safeParse(reply.data).success)
        throw new Error('Desktop playback interruption was unavailable.');
    });
  };
}

function redeem(
  endpoint: string,
  grant: string,
  session: SessionRef,
  signal: AbortSignal,
): Promise<{ socket: WebSocket; connection: VoiceAudioConnection }> {
  const socket = new WebSocket(endpoint);
  socket.binaryType = 'arraybuffer';
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const options = { once: true, signal: listeners.signal };
    const refuse = () => {
      listeners.abort();
      socket.close();
      reject(new Error('The desktop audio socket could not be admitted.'));
    };
    signal.addEventListener('abort', refuse, options);
    socket.addEventListener('close', refuse, options);
    socket.addEventListener('error', refuse, options);
    socket.addEventListener(
      'open',
      () => {
        try {
          signal.throwIfAborted();
          socket.send(JSON.stringify({ kind: 'redeemAudioGrant', grant }));
        } catch {
          refuse();
        }
      },
      options,
    );
    socket.addEventListener(
      'message',
      ({ data }: MessageEvent<unknown>) => {
        try {
          signal.throwIfAborted();
          if (
            typeof data !== 'string' ||
            data.length > firstControlBytes ||
            encoder.encode(data).length > firstControlBytes
          )
            return refuse();
          const parsed = VoiceAudioConnectionSchema.safeParse(JSON.parse(data));
          if (
            !parsed.success ||
            !sameSession(parsed.data.session, session) ||
            parsed.data.negotiation.directions !== duplex.directions
          )
            return refuse();
          listeners.abort();
          resolve({ socket, connection: parsed.data });
        } catch {
          refuse();
        }
      },
      options,
    );
  });
}

/** Owns one socket with one in-flight batch. VoiceAudioLink owns the capture queue and stream cursors. */
class DesktopVoiceAudioTransport implements VoiceAudioTransport {
  private readonly lifetime = new AbortController();
  private events?: VoiceAudioTransportEvents;
  private writing = false;

  constructor(
    private readonly socket: WebSocket,
    readonly connection: VoiceAudioConnection,
    private readonly interrupt: (signal: AbortSignal) => Promise<void>,
  ) {
    const options = { signal: this.lifetime.signal };
    socket.addEventListener('close', () => this.close(), options);
    socket.addEventListener('error', () => this.close(), options);
    socket.addEventListener('message', ({ data }: MessageEvent<unknown>) => this.receive(data), options);
  }

  listen(events: VoiceAudioTransportEvents): () => void {
    if (this.events) throw new Error('Desktop audio already has a listener.');
    if (this.lifetime.signal.aborted) {
      events.closed();
      return () => undefined;
    }
    this.events = events;
    return () => {
      if (this.events === events) this.events = undefined;
    };
  }

  async write(messages: readonly (VoiceAudioStreamControl | Uint8Array)[], signal: AbortSignal): Promise<void> {
    if (this.writing || messages.length < 1 || messages.length > 2) {
      this.close();
      throw new Error('Invalid desktop audio write order.');
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(writeDeadlineMs)]);
    this.writing = true;
    try {
      for (const message of messages) {
        this.assertOpen(deadline);
        this.socket.send(this.encode(message));
        // bufferedAmount covers the Chromium send buffer. The relay and sidecar separately own their queues.
        while (this.socket.bufferedAmount > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, drainPollMs));
          this.assertOpen(deadline);
        }
        this.assertOpen(deadline);
      }
    } catch (error) {
      this.close();
      throw error;
    } finally {
      this.writing = false;
    }
  }

  requestInterruption(signal: AbortSignal): Promise<void> {
    this.assertOpen(signal);
    return this.interrupt(AbortSignal.any([signal, this.lifetime.signal]));
  }

  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    const events = this.events;
    this.events = undefined;
    this.socket.close();
    events?.closed();
  }

  private receive(data: unknown): void {
    const events = this.events;
    if (events && data instanceof ArrayBuffer && data.byteLength <= maxFrameBytes) {
      events.message('binary', new Uint8Array(data));
    } else if (events && typeof data === 'string' && data.length <= streamControl.maxBytes) {
      const bytes = encoder.encode(data);
      // VoiceAudioLink applies the C-A control schema and current stream epoch.
      if (bytes.byteLength <= streamControl.maxBytes) events.message('control', bytes);
      else this.close();
    } else {
      this.close();
    }
  }

  private assertOpen(signal: AbortSignal): void {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error('The desktop audio socket is closed.');
  }

  private encode(message: VoiceAudioStreamControl | Uint8Array): string | Uint8Array<ArrayBuffer> {
    if (message instanceof Uint8Array) {
      if (!(message.buffer instanceof ArrayBuffer) || message.byteLength > maxFrameBytes)
        throw new Error('Invalid desktop audio frame.');
      return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
    }
    const parsed = VoiceAudioStreamControlSchema.safeParse(message);
    if (!parsed.success) throw new Error('Invalid desktop audio control.');
    const text = JSON.stringify(parsed.data);
    if (encoder.encode(text).byteLength > streamControl.maxBytes)
      throw new Error('Invalid desktop audio control size.');
    return text;
  }
}
