import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { type RawData } from 'ws';
import { VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';

const { firstControlDeadlineMs, nativeControl, streamControl } = VOICE_AUDIO_LIMITS;
const maxFrameOverhead = 14;
const closeFrameReserve = 131;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const boundedWebSocket = {
  perMessageDeflate: false,
  autoPong: false,
  maxFragments: nativeControl.fragmentsPerMessage,
  maxBufferedChunks: 64,
};

export function audioText(raw: Buffer, binary: boolean, maxBytes: number = streamControl.maxBytes): unknown {
  if (binary || raw.byteLength > maxBytes) throw new Error('Invalid audio control message.');
  return JSON.parse(decoder.decode(raw));
}

/** Independent receive credit, initialized once per physical connection or direction. */
export class AudioCredit {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
    private readonly clock = () => performance.now(),
  ) {
    this.tokens = capacity;
    this.last = clock();
  }

  spend(amount: number): boolean {
    const now = this.clock();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) * this.perSecond) / 1000);
    this.last = now;
    if (amount > this.tokens) return false;
    this.tokens -= amount;
    return true;
  }
}

type Receiver = (raw: Buffer, binary: boolean) => void;
export type AudioWireMessage = string | Uint8Array;

/** One receiving phase and a lifetime fence backed by the physical connection. */
export class AudioSocket {
  private readonly lifetime = new AbortController();
  private receive?: Receiver;
  private readonly nativeCredit = new AudioCredit(nativeControl.messageBurst, nativeControl.messagesPerSecond);
  readonly signal = this.lifetime.signal;
  readonly closed: Promise<void>;
  private readonly cancelAttempt = () => this.close();

  constructor(
    private readonly socket: WebSocket,
    private readonly peer: IncomingMessage['socket'],
    private attempt?: AbortSignal,
    private readonly pendingWireBytes: number = nativeControl.pendingWireBytes,
  ) {
    this.closed = new Promise((resolve) => socket.once('close', () => resolve()));
    socket.on('message', (raw: RawData, binary) => {
      try {
        this.assertCurrent();
        if (!this.receive || !Buffer.isBuffer(raw)) throw new Error('Unexpected audio message.');
        this.receive(raw, binary);
      } catch {
        this.close();
      }
    });
    socket.on('error', () => this.close());
    socket.once('close', () => {
      this.detachAttempt();
      this.lifetime.abort();
    });
    peer.once('end', () => this.close());
    peer.once('close', () => this.close());
    socket.on('ping', (data) => this.nativeFrame(data, true));
    socket.on('pong', (data) => this.nativeFrame(data, false));
    if (attempt?.aborted) this.close();
    else attempt?.addEventListener('abort', this.cancelAttempt, { once: true });
  }

  handoff(): void {
    this.attempt?.throwIfAborted();
    this.assertCurrent();
    this.detachAttempt();
  }

  private detachAttempt(): void {
    this.attempt?.removeEventListener('abort', this.cancelAttempt);
    this.attempt = undefined;
  }

  assertCurrent(): void {
    this.signal.throwIfAborted();
    if (this.socket.readyState !== WebSocket.OPEN || this.peer.destroyed || this.peer.readableEnded)
      throw new Error('Audio socket closed.');
  }

  listen(receiver: Receiver | undefined): void {
    this.receive = receiver;
  }

  private assertWriteCapacity(bytes: number): void {
    if (this.socket.bufferedAmount + bytes + maxFrameOverhead > this.pendingWireBytes - closeFrameReserve)
      throw new Error('Audio write backlog exceeded.');
  }

  private nativeFrame(data: Buffer, ping: boolean): void {
    try {
      this.assertCurrent();
      if (!this.nativeCredit.spend(1)) throw new Error('Audio native control rate exceeded.');
      if (ping) {
        this.assertWriteCapacity(data.byteLength);
        this.socket.pong(data);
      }
    } catch {
      this.close();
    }
  }

  /** Idle probes detect a half-open control connection. Observed close/error fences immediately. */
  monitorControl(): void {
    let pending: Buffer | undefined;
    this.socket.on('pong', (data) => {
      if (pending?.equals(data)) pending = undefined;
    });
    const interval = setInterval(() => {
      if (pending) return this.close();
      try {
        this.assertCurrent();
        pending = randomBytes(8);
        this.assertWriteCapacity(pending.byteLength);
        this.socket.ping(pending);
      } catch {
        this.close();
      }
    }, firstControlDeadlineMs);
    interval.unref();
    this.signal.addEventListener('abort', () => clearInterval(interval), { once: true });
  }

  async write(messages: readonly AudioWireMessage[], assertAuthority: () => void = () => undefined): Promise<void> {
    const deadline = AbortSignal.timeout(1000);
    const signal = AbortSignal.any([this.signal, deadline]);
    try {
      for (const message of messages) {
        this.assertCurrent();
        assertAuthority();
        this.assertWriteCapacity(typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength);
        // The callback means ws flushed this write to the socket. Also account for bytes buffered by ws itself.
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(new Error('Audio write stopped.'));
          if (signal.aborted) return abort();
          signal.addEventListener('abort', abort, { once: true });
          this.socket.send(message, (error) => {
            signal.removeEventListener('abort', abort);
            try {
              if (error) throw error;
              this.assertCurrent();
              assertAuthority();
              resolve();
            } catch (failure) {
              reject(failure);
            }
          });
        });
        this.assertCurrent();
        assertAuthority();
        while (this.socket.bufferedAmount !== 0) {
          await delay(1, undefined, { signal });
          this.assertCurrent();
          assertAuthority();
        }
      }
      this.assertCurrent();
      assertAuthority();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.detachAttempt();
    this.receive = undefined;
    this.lifetime.abort();
    this.socket.terminate();
  }
}

export function connectSidecarSocket(
  endpoint: string,
  maxPayload: number,
  signal: AbortSignal,
  verifyUpgrade?: (response: IncomingMessage, websocketKey: string) => boolean,
  pendingWireBytes?: number,
): Promise<AudioSocket> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let key: string | undefined;
    const socket = new WebSocket(endpoint, {
      ...boundedWebSocket,
      maxPayload,
      followRedirects: false,
      agent: false,
      finishRequest(request) {
        const actual = request.getHeader('Sec-WebSocket-Key');
        if (typeof actual === 'string') key = actual;
        request.end();
      },
    });
    const abort = () => socket.terminate();
    signal.addEventListener('abort', abort, { once: true });
    let peer: IncomingMessage['socket'] | undefined;
    let verified = !verifyUpgrade;
    socket.once('upgrade', (response: IncomingMessage) => {
      peer = response.socket;
      if (verifyUpgrade && key) verified = verifyUpgrade(response, key);
    });
    socket.on('error', () => undefined);
    socket.once('close', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('Sidecar connection closed.'));
    });
    socket.once('open', () => {
      if (
        !verified ||
        signal.aborted ||
        !peer ||
        peer.remoteAddress !== '127.0.0.1' ||
        peer.localAddress !== '127.0.0.1'
      ) {
        socket.terminate();
        return;
      }
      const opened = new AudioSocket(socket, peer, signal, pendingWireBytes);
      signal.removeEventListener('abort', abort);
      resolve(opened);
    });
  });
}
