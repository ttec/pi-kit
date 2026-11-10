import { VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';

interface ScheduledBlock {
  node: AudioBufferSourceNode;
  endSample: number;
}

// This ceiling applies only to unplayed browser output. The wire and relay keep their own limits.
const playbackCeilingSeconds = 2;
const stableDeliverySeconds = 2;
const riseObservations = 2;
const renderQuantumFrames = 128;
const maxPacketSamples =
  (VOICE_AUDIO_LIMITS.maxFrameBytes - VOICE_AUDIO_LIMITS.headerBytes) / VOICE_AUDIO_LIMITS.sampleBytes;

export class BrowserVoicePlayback {
  private waiting: Uint8Array[] = [];
  private waitingSamples = 0;
  private scheduled = new Set<ScheduledBlock>();
  private endSample: number | undefined;
  private primed = false;
  private readonly ceilingSamples: number;
  private readonly reserveStep: number;
  private readonly maxReserve: number;
  private readonly clockTolerance: number;
  private reserveSamples: number;
  private previousDelivery?: { at: number; samples: number };
  private phaseLag = 0;
  private lateObservations = 0;
  private stableSamples = 0;
  underruns = 0;
  droppedFrames = 0;

  constructor(
    private readonly context: AudioContext,
    private readonly sampleRateHz: number,
  ) {
    this.ceilingSamples = sampleRateHz * playbackCeilingSeconds;
    this.reserveStep = (sampleRateHz * VOICE_AUDIO_LIMITS.captureBlockMs) / 1000;
    // Leave headroom for the packet that completes the fill.
    this.maxReserve = this.ceilingSamples - maxPacketSamples;
    this.reserveSamples = (sampleRateHz * VOICE_AUDIO_LIMITS.playbackStartMs) / 1000;
    this.clockTolerance = Math.ceil((renderQuantumFrames * sampleRateHz) / context.sampleRate);
  }

  /** Returns false on overflow, with every unplayed source already stopped. */
  push(pcm: Uint8Array): boolean {
    const now = this.nowSample();
    this.prune(now);
    if (this.endSample !== undefined && this.endSample <= now) {
      this.endSample = undefined;
      if (this.primed) {
        this.underruns++;
        this.primed = false;
        this.reserveSamples = Math.min(this.maxReserve, this.reserveSamples + this.reserveStep);
        this.resetDelivery();
      }
    }

    const incoming = pcm.byteLength / VOICE_AUDIO_LIMITS.sampleBytes;
    const scheduled = this.endSample === undefined ? 0 : this.endSample - now;
    if (scheduled + this.waitingSamples + incoming > this.ceilingSamples) {
      this.clear();
      this.droppedFrames++;
      return false;
    }

    this.observeDelivery(now, incoming);
    this.waiting.push(pcm);
    this.waitingSamples += incoming;
    if (!this.primed && this.waitingSamples < this.reserveSamples) return true;

    this.drainWaiting();
    this.primed = true;
    return true;
  }

  finishSegment(): void {
    this.drainWaiting();
    this.primed = false;
    this.resetDelivery();
  }

  clear(): void {
    this.prune(this.nowSample());
    this.droppedFrames += this.waiting.length + this.scheduled.size;
    this.waiting = [];
    this.waitingSamples = 0;
    this.endSample = undefined;
    this.primed = false;
    this.resetDelivery();
    for (const { node } of this.scheduled) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    this.scheduled.clear();
  }

  private drainWaiting(): void {
    if (!this.waiting.length) return;
    const start = Math.ceil(this.context.currentTime * this.sampleRateHz);
    this.endSample = Math.max(this.endSample ?? start, start);
    for (const block of this.waiting) this.schedule(block);
    this.waiting = [];
    this.waitingSamples = 0;
  }

  private observeDelivery(at: number, samples: number): void {
    const previous = this.previousDelivery;
    this.previousDelivery = { at, samples };
    if (!previous) return;

    // The link already validated contiguous source positions. Each previous packet's
    // duration is the corresponding advance on that source timeline.
    const elapsed = at - previous.at;
    const variation = elapsed - previous.samples;
    this.phaseLag = Math.min(this.maxReserve, Math.max(0, this.phaseLag + variation));
    const needed = this.phaseLag + this.reserveStep;
    if (needed <= this.reserveSamples) this.lateObservations = 0;
    else if (variation > this.clockTolerance && ++this.lateObservations >= riseObservations) {
      this.reserveSamples = Math.min(this.maxReserve, needed, this.reserveSamples + this.reserveStep);
      this.lateObservations = 0;
    }

    // Release reserve gradually after actual, normally paced audio. A pause or a
    // burst of packets does not accumulate stable delivery.
    this.stableSamples =
      elapsed > 0 && Math.abs(variation) <= this.clockTolerance ? this.stableSamples + previous.samples : 0;
    if (this.stableSamples >= this.sampleRateHz * stableDeliverySeconds) {
      this.reserveSamples = Math.max(2 * this.reserveStep, this.reserveSamples - this.reserveStep);
      this.phaseLag = 0;
      this.lateObservations = 0;
      this.stableSamples = 0;
    }
  }

  private resetDelivery(): void {
    this.previousDelivery = undefined;
    this.phaseLag = 0;
    this.lateObservations = 0;
    this.stableSamples = 0;
  }

  private nowSample(): number {
    return Math.floor(this.context.currentTime * this.sampleRateHz);
  }

  private prune(now: number): void {
    for (const block of this.scheduled) {
      if (block.endSample > now) break;
      this.remove(block);
    }
  }

  private remove(block: ScheduledBlock): void {
    if (!this.scheduled.delete(block)) return;
    block.node.onended = null;
    block.node.disconnect();
  }

  private schedule(pcm: Uint8Array): void {
    const start = this.endSample ?? this.nowSample();
    const count = pcm.byteLength / VOICE_AUDIO_LIMITS.sampleBytes;
    const buffer = this.context.createBuffer(1, count, this.sampleRateHz);
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < count; index++) {
      samples[index] = view.getInt16(index * VOICE_AUDIO_LIMITS.sampleBytes, true) / 32768;
    }

    const node = this.context.createBufferSource();
    node.buffer = buffer;
    const block = { node, endSample: start + count };
    node.onended = () => this.remove(block);
    try {
      node.connect(this.context.destination);
      node.start(start / this.sampleRateHz);
    } catch (error) {
      node.onended = null;
      node.disconnect();
      throw error;
    }
    this.scheduled.add(block);
    this.endSample = block.endSample;
  }
}
