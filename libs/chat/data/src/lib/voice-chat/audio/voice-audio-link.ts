import { floatToPcm16Bytes } from '@pi-kit/chat/util';
import {
  advanceVoiceAudioCursor,
  advanceVoiceAudioEpoch,
  decodeVoiceAudioFrame,
  encodeVoiceAudioFrame,
  VOICE_AUDIO_LIMITS,
  VoiceAudioStreamControlSchema,
  type VoiceAudioCaptureFinal,
  type VoiceAudioConnection,
  type VoiceAudioCursor,
  type VoiceAudioEpochAdvance,
  type VoiceAudioStreamControl,
} from '@pi-kit/protocol';
import type { VoiceAudioTransport } from './voice-audio-transport';

export type AudioDirection = VoiceAudioCursor['direction'];
export type AudioLinkIssue = 'connection-lost' | 'protocol-error' | 'audio-discontinuity';

interface LinkEvents {
  playback(pcm: Uint8Array): boolean;
  clearPlayback(): void;
  finishPlayback(): void;
  dropped(count: number): void;
  overflow(): void;
  failed(issue: AudioLinkIssue): void;
}

interface CaptureBlock {
  samples: Float32Array;
  epoch: number;
  final: boolean;
  acknowledge(): void;
}

const { streamControl, ratePerDirection } = VOICE_AUDIO_LIMITS;
const writeDeadlineMs = 1000;

class Credit {
  private tokens: number;
  private at = performance.now();

  constructor(
    private readonly capacity: number,
    private readonly rate: number,
  ) {
    this.tokens = capacity;
  }

  spend(cost: number): boolean {
    const now = performance.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.at) * this.rate) / 1000);
    this.at = now;
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

function cursor(direction: AudioDirection, streamEpoch: number | undefined): VoiceAudioCursor | undefined {
  return streamEpoch === undefined ? undefined : { direction, streamEpoch, sequence: 0, sampleOffset: '0' };
}

export class VoiceAudioLink {
  private readonly controller = new AbortController();
  private readonly controls = new Credit(streamControl.messageBurst, streamControl.messagesPerSecond);
  private readonly samples = new Credit(ratePerDirection.sampleBurst, ratePerDirection.samplesPerSecond);
  private readonly bytes = new Credit(ratePerDirection.wireByteBurst, ratePerDirection.wireBytesPerSecond);
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private capture: VoiceAudioCursor | undefined;
  private playback: VoiceAudioCursor | undefined;
  private queued: CaptureBlock[] = [];
  private heldSamples = 0;
  private captureWork: Promise<void> | undefined;
  private write: Promise<void> | undefined;
  private interruption: Promise<void> | undefined;
  private pendingInterruptionEpoch: number | undefined;
  private reporting: Promise<void> | undefined;
  private muted = false;
  private failed = false;
  private unlisten: (() => void) | undefined;

  constructor(
    private readonly transport: VoiceAudioTransport,
    readonly connection: VoiceAudioConnection,
    private readonly events: LinkEvents,
  ) {
    this.capture = cursor('capture', connection.captureEpoch);
    this.playback = cursor('playback', connection.playbackEpoch);
  }

  get captureEpoch(): number | undefined {
    return this.capture?.streamEpoch;
  }

  /** Ordinary retry can wait for the old ordered write and report, each with a deadline. */
  get retirement(): Promise<void> | undefined {
    return this.reporting;
  }

  private get active(): boolean {
    return !this.failed && !this.controller.signal.aborted;
  }

  listen(): void {
    const unlisten = this.transport.listen({
      message: (kind, bytes) => {
        if (!this.active) return;
        if (kind === 'control') this.receiveControl(bytes);
        else this.receivePlayback(bytes);
      },
      closed: () => {
        if (this.failed) this.close();
        else this.fail('connection-lost');
      },
    });
    if (this.active) this.unlisten = unlisten;
    else unlisten();
  }

  enqueueCapture(block: CaptureBlock): void {
    if (!this.active || block.epoch !== this.capture?.streamEpoch) return;
    if (this.heldSamples + block.samples.length > ratePerDirection.sampleBurst) {
      this.events.dropped(1);
      this.overflow('capture');
      return;
    }
    this.queued.push(block);
    this.heldSamples += block.samples.length;
    this.captureWork ??= Promise.resolve().then(() => this.sendCapture());
  }

  async drainCapture(): Promise<void> {
    await this.captureWork;
    if (!this.active) throw new Error('The audio connection stopped.');
  }

  discardQueuedCapture(): void {
    this.events.dropped(this.queued.length);
    for (const block of this.queued) this.heldSamples -= block.samples.length;
    this.queued = [];
  }

  async advanceCapture(): Promise<void> {
    const current = this.capture;
    if (!this.active || !current) throw new Error('No current capture epoch.');
    try {
      const control: VoiceAudioEpochAdvance = {
        kind: 'advanceEpoch',
        direction: 'capture',
        streamEpoch: current.streamEpoch + 1,
      };
      this.capture = advanceVoiceAudioEpoch(current, control);
      await this.send([control]);
    } catch (error) {
      this.fail('connection-lost');
      throw error;
    }
  }

  interruptPlayback(): Promise<void> {
    if (!this.active || !this.playback || this.muted) return this.interruption ?? Promise.resolve();
    this.muted = true;
    this.events.clearPlayback();
    this.pendingInterruptionEpoch = this.playback.streamEpoch;
    this.interruption ??= Promise.resolve().then(() => this.sendInterruptions());
    return this.interruption;
  }

  private async sendInterruptions(): Promise<void> {
    try {
      while (this.active && this.pendingInterruptionEpoch !== undefined) {
        const epoch = this.pendingInterruptionEpoch;
        this.pendingInterruptionEpoch = undefined;
        await this.deadline((signal) => {
          // A newer authoritative epoch already cleared the output that this request targeted.
          if (!this.active || epoch !== this.playback?.streamEpoch) return Promise.resolve();
          return this.transport.requestInterruption(signal);
        });
      }
    } catch {
      this.fail('connection-lost');
    } finally {
      this.interruption = undefined;
    }
  }

  overflow(direction: AudioDirection): void {
    const epoch = direction === 'capture' ? this.capture?.streamEpoch : this.playback?.streamEpoch;
    if (!this.active || epoch === undefined) return;
    this.events.overflow();
    this.fail('audio-discontinuity', {
      kind: 'audioDiscontinuity',
      code: 'AUDIO_DISCONTINUITY',
      direction,
      streamEpoch: epoch,
    });
  }

  close(): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.pendingInterruptionEpoch = undefined;
    this.unlisten?.();
    this.unlisten = undefined;
    this.discardQueuedCapture();
    this.transport.close();
  }

  private fail(issue: AudioLinkIssue, report?: VoiceAudioStreamControl): void {
    if (!this.active) return;
    this.failed = true;
    this.discardQueuedCapture();
    if (report) this.reporting = this.reportAndClose(report);
    else this.close();
    this.events.failed(issue);
  }

  private async reportAndClose(report: VoiceAudioStreamControl): Promise<void> {
    try {
      await this.write;
      if (!this.controller.signal.aborted) await this.send([report]);
    } catch {
      // A partial or failed write makes further reports on this connection unsafe.
    } finally {
      this.close();
    }
  }

  private async sendCapture(): Promise<void> {
    try {
      while (this.active) {
        const block = this.queued.shift();
        if (!block) break;
        const current = this.capture;
        if (!current || current.streamEpoch !== block.epoch) {
          this.heldSamples -= block.samples.length;
          this.events.dropped(1);
          continue;
        }
        const position = {
          streamEpoch: current.streamEpoch,
          sequence: current.sequence,
          sampleOffset: current.sampleOffset,
          sampleCount: block.samples.length,
        };
        const header = {
          ...position,
          direction: 'capture' as const,
          framingVersion: this.connection.negotiation.framingVersion,
        };
        const final: VoiceAudioCaptureFinal | undefined = block.final
          ? { kind: 'captureFinal', ...position }
          : undefined;
        try {
          const next = advanceVoiceAudioCursor(current, header, final);
          const frame = encodeVoiceAudioFrame(header, floatToPcm16Bytes(block.samples));
          await this.send(final ? [final, frame] : [frame]);
          this.heldSamples -= block.samples.length;
          if (!this.active) return;
          if (!next) {
            this.fail('connection-lost');
            return;
          }
          this.capture = next;
          block.acknowledge();
        } catch {
          this.events.dropped(1);
          this.fail('connection-lost');
        }
      }
    } finally {
      this.captureWork = undefined;
    }
  }

  private send(messages: readonly (VoiceAudioStreamControl | Uint8Array)[]): Promise<void> {
    const write = this.deadline((signal) => this.transport.write(messages, signal));
    this.write = write;
    return write.finally(() => {
      if (this.write === write) this.write = undefined;
    });
  }

  private async deadline(operation: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const parent = this.controller.signal;
    parent.throwIfAborted();
    const controller = new AbortController();
    let cancel!: () => void;
    const stopped = new Promise<never>((_resolve, reject) => {
      cancel = () => {
        controller.abort();
        reject(new Error('The audio transport operation stopped.'));
      };
    });
    const timer = setTimeout(cancel, writeDeadlineMs);
    parent.addEventListener('abort', cancel, { once: true });
    try {
      await Promise.race([
        stopped,
        Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return operation(controller.signal);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      parent.removeEventListener('abort', cancel);
    }
  }

  private receiveControl(bytes: Uint8Array): void {
    if (bytes.byteLength > streamControl.maxBytes || !this.controls.spend(1)) {
      this.fail('protocol-error');
      return;
    }
    try {
      const control = VoiceAudioStreamControlSchema.parse(JSON.parse(this.decoder.decode(bytes)));
      if (control.kind === 'advanceEpoch' && control.direction === 'playback' && this.playback) {
        const next = advanceVoiceAudioEpoch(this.playback, control);
        this.events.clearPlayback();
        if (typeof window !== 'undefined' && window.piKit?.voiceDebug === true)
          console.info(`PI_KIT_VOICE_INTERRUPT player ${Date.now()}`);
        this.playback = next;
        this.muted = false;
        return;
      }
      if (control.kind === 'playbackEnd') {
        const current = this.playback;
        if (
          current?.streamEpoch !== control.streamEpoch ||
          current.sequence !== control.sequence ||
          current.sampleOffset !== control.sampleOffset
        )
          throw new Error('Unexpected playback boundary.');
        if (!this.muted) this.events.finishPlayback();
        return;
      }
      if (control.kind === 'audioDiscontinuity') {
        const current = control.direction === 'playback' ? this.playback : this.capture;
        if (current?.streamEpoch === control.streamEpoch) {
          this.fail('audio-discontinuity');
          return;
        }
      }
      this.fail('protocol-error');
    } catch {
      this.fail('protocol-error');
    }
  }

  private receivePlayback(bytes: Uint8Array): void {
    let frame: ReturnType<typeof decodeVoiceAudioFrame>;
    try {
      frame = decodeVoiceAudioFrame(bytes);
    } catch {
      this.events.dropped(1);
      return;
    }
    if (!this.samples.spend(frame.header.sampleCount) || !this.bytes.spend(bytes.byteLength)) {
      this.events.dropped(1);
      this.fail('protocol-error');
      return;
    }
    if (frame.header.direction !== 'playback' || !this.playback) {
      this.events.dropped(1);
      return;
    }
    let next: VoiceAudioCursor | null;
    try {
      next = advanceVoiceAudioCursor(this.playback, frame.header);
    } catch {
      this.events.dropped(1);
      return;
    }
    if (this.muted) this.events.dropped(1);
    else if (!this.events.playback(frame.pcm)) this.overflow('playback');
    if (next) this.playback = next;
    else this.fail('connection-lost');
  }
}
