import {
  VOICE_AUDIO_LIMITS,
  VoiceAudioStreamControlSchema,
  VoiceSidecarCaptureEpochReadySchema,
  VoiceSidecarPlaybackEpochReadySchema,
  advanceVoiceAudioCursor,
  advanceVoiceAudioEpoch,
  decodeVoiceAudioFrame,
  encodeVoiceAudioFrame,
  type VoiceAudioCaptureFinal,
  type VoiceAudioConnection,
  type VoiceAudioCursor,
  type VoiceAudioEpochAdvance,
  type VoiceAudioFrame,
  type VoiceAudioPlaybackEnd,
  type VoiceAudioStreamControl,
} from '@pi-kit/protocol';
import { AudioCredit, AudioSocket, audioText } from './audio-socket';

const { ratePerDirection: rate, streamControl } = VOICE_AUDIO_LIMITS;
const epochReadyTimeoutMs = 1000;
type Direction = VoiceAudioCursor['direction'];
type RelaySocket = Pick<AudioSocket, 'listen' | 'write'>;
const initial = (direction: Direction): VoiceAudioCursor => ({
  direction,
  sequence: 0,
  streamEpoch: 0,
  sampleOffset: '0',
});

interface PendingWrite {
  readonly samples: number;
  readonly bytes: number;
  readonly discardOnAdvance?: boolean;
  run(): Promise<void>;
}

/** One ordered physical writer. Hold the budget until the in-flight write drains. */
class AudioWriteQueue {
  private readonly entries: PendingWrite[] = [];
  private inFlight?: PendingWrite;
  private heldSamples = 0;
  private heldBytes = 0;
  private heldControls = 0;
  private running = false;
  private stopped = false;

  constructor(
    private readonly failed: () => void,
    private predecessor?: Promise<void>,
  ) {}

  offer(entry: PendingWrite): boolean {
    const samples = this.heldSamples + entry.samples;
    const bytes = this.heldBytes + entry.bytes;
    if (this.stopped || samples > rate.sampleBurst || bytes > rate.wireByteBurst) return false;
    if (this.heldControls >= streamControl.messageBurst && !entry.samples) return false;
    this.heldSamples = samples;
    this.heldBytes = bytes;
    if (!entry.samples) this.heldControls++;
    this.entries.push(entry);
    if (!this.running) {
      this.running = true;
      setImmediate(() => void this.drain());
    }
    return true;
  }

  clearAudio(): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i].samples || this.entries[i].discardOnAdvance) this.release(this.entries.splice(i, 1)[0]);
    }
  }

  clear(): void {
    for (const entry of this.entries) this.release(entry);
    this.entries.length = 0;
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  private release(entry: PendingWrite): void {
    this.heldSamples -= entry.samples;
    this.heldBytes -= entry.bytes;
    if (!entry.samples) this.heldControls--;
  }

  private async drain(): Promise<void> {
    try {
      if (this.predecessor) {
        await this.predecessor;
        this.predecessor = undefined;
      }
      while (!this.stopped) {
        const entry = this.entries.shift();
        if (!entry) break;
        this.inFlight = entry;
        await entry.run();
        this.release(entry);
        this.inFlight = undefined;
      }
    } catch {
      this.stop();
      this.failed();
    } finally {
      if (this.inFlight) this.release(this.inFlight);
      this.inFlight = undefined;
      this.running = false;
    }
  }
}

class AudioFlow {
  private input: VoiceAudioCursor | null;
  private output: VoiceAudioCursor | null;
  private finalCapture?: VoiceAudioCaptureFinal;
  private readonly samples = new AudioCredit(rate.sampleBurst, rate.samplesPerSecond);
  private readonly bytes = new AudioCredit(rate.wireByteBurst, rate.wireBytesPerSecond);

  constructor(
    direction: Direction,
    private readonly target: RelaySocket,
    private readonly queue: AudioWriteQueue,
    private readonly current: () => void,
    private readonly ended: () => void,
  ) {
    this.input = initial(direction);
    this.output = initial(direction);
  }

  get inputEpoch(): number | undefined {
    return this.input?.streamEpoch;
  }
  get outputEpoch(): number | undefined {
    return this.output?.streamEpoch;
  }

  final(control: VoiceAudioCaptureFinal): void {
    const cursor = this.input;
    if (
      !cursor ||
      cursor.closed ||
      this.finalCapture ||
      control.streamEpoch !== cursor.streamEpoch ||
      control.sequence !== cursor.sequence ||
      control.sampleOffset !== cursor.sampleOffset
    )
      throw new Error('Unexpected capture remainder.');
    this.finalCapture = control;
  }

  receive(frame: VoiceAudioFrame, wireBytes: number, discard: boolean): boolean {
    if (!this.input || !this.samples.spend(frame.header.sampleCount) || !this.bytes.spend(wireBytes))
      throw new Error('Audio receive limit exceeded.');
    const final = this.finalCapture;
    this.input = advanceVoiceAudioCursor(this.input, frame.header, final);
    const exhausted = this.input === null;
    this.finalCapture = undefined;
    if (discard) {
      if (!this.input) this.ended();
      return true;
    }
    return this.queue.offer({
      samples: frame.header.sampleCount,
      bytes: wireBytes,
      run: async () => {
        this.current();
        const cursor = this.output;
        if (!cursor || cursor.streamEpoch !== frame.header.streamEpoch) return;
        const header = { ...frame.header, sequence: cursor.sequence, sampleOffset: cursor.sampleOffset };
        const marker = final && { ...final, sequence: cursor.sequence, sampleOffset: cursor.sampleOffset };
        const next = advanceVoiceAudioCursor(cursor, header, marker);
        const pcm = encodeVoiceAudioFrame(header, frame.pcm);
        this.output = next;
        await this.target.write(marker ? [JSON.stringify(marker), pcm] : [pcm], this.current);
        if (!next || exhausted) this.ended();
      },
    });
  }

  endPlayback(control: VoiceAudioPlaybackEnd, discard: boolean): boolean {
    const cursor = this.input;
    if (
      !cursor ||
      cursor.direction !== 'playback' ||
      control.streamEpoch !== cursor.streamEpoch ||
      control.sequence !== cursor.sequence ||
      control.sampleOffset !== cursor.sampleOffset
    )
      throw new Error('Unexpected playback boundary.');
    if (discard) return true;
    return this.queue.offer({
      samples: 0,
      bytes: 0,
      discardOnAdvance: true,
      run: async () => {
        this.current();
        const output = this.output;
        if (!output || output.streamEpoch !== control.streamEpoch) return;
        await this.target.write(
          [JSON.stringify({ ...control, sequence: output.sequence, sampleOffset: output.sampleOffset })],
          this.current,
        );
      },
    });
  }

  advanceInput(control: VoiceAudioEpochAdvance): void {
    if (!this.input || this.finalCapture) throw new Error('Unexpected audio epoch.');
    this.input = advanceVoiceAudioEpoch(this.input, control);
  }

  queueAdvance(
    control: VoiceAudioEpochAdvance,
    options: {
      send?: (commit: () => void) => Promise<void>;
      committed?: () => void;
    } = {},
  ): void {
    this.queue.clearAudio();
    if (
      !this.queue.offer({
        samples: 0,
        bytes: 0,
        run: async () => {
          this.current();
          if (!this.output) throw new Error('Audio position exhausted.');
          const next = advanceVoiceAudioEpoch(this.output, control);
          if (options.send)
            return options.send(() => {
              this.output = next;
            });
          this.output = next;
          options.committed?.();
          await this.target.write([JSON.stringify(control)], this.current);
        },
      })
    )
      throw new Error('Audio control queue full.');
  }
}

/** Admission supplies the two actual sockets. This relay never mints session or connection authority. */
export class AudioRelay {
  private readonly desktopQueue: AudioWriteQueue;
  private readonly sidecarQueue = new AudioWriteQueue(() => this.retireWhileRunning());
  private readonly desktopCredit = new AudioCredit(streamControl.messageBurst, streamControl.messagesPerSecond);
  private readonly sidecarCredit = new AudioCredit(streamControl.messageBurst, streamControl.messagesPerSecond);
  private readonly capture?: AudioFlow;
  private readonly playback?: AudioFlow;
  private playbackAdvance?: {
    control: VoiceAudioEpochAdvance;
    sent: boolean;
    ready: boolean;
    timer: ReturnType<typeof setTimeout>;
  };
  private captureAdvance?: {
    epoch: number;
    commit(): void;
    settle(): void;
  };
  private phase: 'running' | 'terminal' | 'stopped' = 'running';

  constructor(
    connection: VoiceAudioConnection,
    private readonly desktop: RelaySocket,
    private readonly sidecar: RelaySocket,
    private readonly current: () => void,
    private readonly retire: () => void,
    private readonly sidecarWriteCurrent: () => void,
    private readonly desktopWriteCurrent: () => void,
    private readonly claimSidecarTerminal: () => void,
    desktopAcknowledgement?: Promise<void>,
  ) {
    this.desktopQueue = new AudioWriteQueue(() => this.retire(), desktopAcknowledgement);
    if (connection.captureEpoch !== undefined)
      this.capture = new AudioFlow('capture', sidecar, this.sidecarQueue, sidecarWriteCurrent, () =>
        this.retireWhileRunning(),
      );
    if (connection.playbackEpoch !== undefined)
      this.playback = new AudioFlow('playback', desktop, this.desktopQueue, desktopWriteCurrent, () =>
        this.retireWhileRunning(),
      );
  }

  listen(): void {
    this.desktop.listen((raw, binary) => this.receive('desktop', raw, binary));
    this.sidecar.listen((raw, binary) => this.receive('sidecar', raw, binary));
  }

  interruptPlayback(): number {
    this.current();
    if (this.phase !== 'running' || this.playback?.inputEpoch === undefined) throw new Error('No current playback.');
    if (this.playbackAdvance) return this.playbackAdvance.control.streamEpoch;
    const control: VoiceAudioEpochAdvance = {
      kind: 'advanceEpoch',
      direction: 'playback',
      streamEpoch: this.playback.inputEpoch + 1,
    };
    if (!VoiceAudioStreamControlSchema.safeParse(control).success) {
      this.retire();
      throw new Error('Playback epoch exhausted.');
    }
    const timer = setTimeout(() => this.retireWhileRunning(), epochReadyTimeoutMs);
    timer.unref();
    const pending = { control, sent: false, ready: false, timer };
    this.playbackAdvance = pending;
    try {
      this.desktopQueue.clearAudio();
      if (
        !this.sidecarQueue.offer({
          samples: 0,
          bytes: 0,
          run: async () => {
            this.current();
            pending.sent = true;
            await this.sidecar.write([JSON.stringify(control)], this.sidecarWriteCurrent);
          },
        })
      )
        throw new Error('Audio control queue full.');
      return control.streamEpoch;
    } catch (error) {
      this.retire();
      throw error;
    }
  }

  stop(): void {
    this.phase = 'stopped';
    this.clearBarriers();
    this.desktopQueue.stop();
    this.sidecarQueue.stop();
  }

  private retireWhileRunning(): void {
    if (this.phase === 'running') this.retire();
  }

  private clearBarriers(): void {
    if (this.playbackAdvance) clearTimeout(this.playbackAdvance.timer);
    this.playbackAdvance = undefined;
    this.captureAdvance?.settle();
  }

  private async sendCaptureAdvance(control: VoiceAudioEpochAdvance, commit: () => void): Promise<void> {
    const timer = setTimeout(() => this.retireWhileRunning(), epochReadyTimeoutMs);
    timer.unref();
    let complete!: () => void;
    const ready = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const pending = {
      epoch: control.streamEpoch,
      commit,
      settle: () => {
        clearTimeout(timer);
        if (this.captureAdvance === pending) this.captureAdvance = undefined;
        complete();
      },
    };
    this.captureAdvance = pending;
    try {
      await this.sidecar.write([JSON.stringify(control)], this.sidecarWriteCurrent);
      await ready;
    } finally {
      pending.settle();
    }
  }

  private receive(role: 'desktop' | 'sidecar', raw: Buffer, binary: boolean): void {
    if (this.phase === 'terminal') return;
    this.current();
    if (this.phase === 'stopped') return;
    if (binary) {
      const frame = decodeVoiceAudioFrame(raw);
      const direction = role === 'desktop' ? 'capture' : 'playback';
      const flow = role === 'desktop' ? this.capture : this.playback;
      if (!flow || frame.header.direction !== direction) throw new Error('Invalid physical audio sender.');
      if (
        !flow.receive(
          frame,
          raw.byteLength,
          role === 'sidecar' && !!this.playbackAdvance && !this.playbackAdvance.ready,
        )
      )
        this.discontinuity(direction);
      return;
    }
    const credit = role === 'desktop' ? this.desktopCredit : this.sidecarCredit;
    if (!credit.spend(1)) throw new Error('Audio control rate exceeded.');
    const value = audioText(raw, binary);
    const captureReady = VoiceSidecarCaptureEpochReadySchema.safeParse(value);
    if (captureReady.success) {
      const pending = this.captureAdvance;
      if (role !== 'sidecar' || !this.capture || pending?.epoch !== captureReady.data.streamEpoch)
        throw new Error('Unexpected capture acknowledgement.');
      pending.commit();
      pending.settle();
      return;
    }
    const ready = VoiceSidecarPlaybackEpochReadySchema.safeParse(value);
    if (ready.success) {
      const pending = this.playbackAdvance;
      if (
        role !== 'sidecar' ||
        !pending?.sent ||
        pending.ready ||
        !this.playback ||
        ready.data.streamEpoch !== pending.control.streamEpoch
      )
        throw new Error('Unexpected playback acknowledgement.');
      this.playback.advanceInput(pending.control);
      clearTimeout(pending.timer);
      pending.ready = true;
      this.playback.queueAdvance(pending.control, {
        committed: () => {
          this.playbackAdvance = undefined;
        },
      });
      return;
    }
    const control = VoiceAudioStreamControlSchema.parse(value);
    if (control.kind === 'audioDiscontinuity') {
      const flow = control.direction === 'capture' ? this.capture : this.playback;
      const sender = control.direction === 'capture' ? 'desktop' : 'sidecar';
      const epoch = role === sender ? flow?.inputEpoch : flow?.outputEpoch;
      if (control.streamEpoch !== epoch) throw new Error('Audio discontinuity is stale.');
      if (role === 'sidecar') this.claimSidecarTerminal();
      this.discontinuity(control.direction);
      return;
    }
    if (control.kind === 'playbackEnd') {
      if (role !== 'sidecar' || !this.playback) throw new Error('Invalid playback boundary sender.');
      if (!this.playback.endPlayback(control, !!this.playbackAdvance && !this.playbackAdvance.ready))
        this.discontinuity('playback');
      return;
    }
    if (role !== 'desktop' || !this.capture) throw new Error('Invalid physical audio control sender.');
    if (control.kind === 'captureFinal') this.capture.final(control);
    else {
      this.capture.advanceInput(control);
      this.capture.queueAdvance(control, { send: (commit) => this.sendCaptureAdvance(control, commit) });
    }
  }

  private discontinuity(direction: Direction): void {
    this.phase = 'terminal';
    this.clearBarriers();
    this.desktopQueue.clear();
    this.sidecarQueue.stop();
    if (
      !this.desktopQueue.offer({
        samples: 0,
        bytes: 0,
        run: async () => {
          const epoch = direction === 'capture' ? this.capture?.inputEpoch : this.playback?.outputEpoch;
          const control: VoiceAudioStreamControl = VoiceAudioStreamControlSchema.parse({
            kind: 'audioDiscontinuity',
            code: 'AUDIO_DISCONTINUITY',
            direction,
            streamEpoch: epoch,
          });
          await this.desktop.write([JSON.stringify(control)], this.desktopWriteCurrent);
          this.retire();
        },
      })
    )
      this.retire();
  }
}
