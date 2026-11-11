import { VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';
import { PlaybackBufferHistory } from './playback-buffer-history';
import { playbackBufferCeilingMs, playbackPreferencePolicy, type PlaybackBufferState } from './playback-buffer-monitor';

interface ScheduledBlock {
  node: AudioBufferSourceNode;
  endSample: number;
}

const renderQuantumFrames = 128;
const maxRateCorrection = 0.01;
const delaySmoothingMs = 150;
const fullCorrectionErrorMs = 30;
const fullRateRampMs = 200;
const pacedDeliveryMs = 100;
const cadenceTolerance = 0.1;
const burstObservations = 2;
const maxPacketSamples =
  (VOICE_AUDIO_LIMITS.maxFrameBytes - VOICE_AUDIO_LIMITS.headerBytes) / VOICE_AUDIO_LIMITS.sampleBytes;

export class BrowserVoicePlayback {
  private waiting: Uint8Array[] = [];
  private waitingSamples = 0;
  private scheduled = new Set<ScheduledBlock>();
  private endSample: number | undefined;
  private primed = false;
  private rate = 1;
  private filteredDelay: number | undefined;
  private sourcePosition = 0;
  private sourceOrigin = 0;
  private pacedSamples = 0;
  private fastArrivals = 0;
  private readonly ceilingSamples: number;
  private readonly reserveStep: number;
  private readonly maxReserve: number;
  private readonly clockTolerance: number;
  private readonly bufferHistory: PlaybackBufferHistory;
  private lastSample = 0;
  private policy: ReturnType<typeof playbackPreferencePolicy>;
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
    preference = 0,
    private readonly noteUnderrun?: (elapsedMs: number) => void,
  ) {
    // This ceiling applies only to unplayed browser output. The wire and relay keep their own limits.
    this.ceilingSamples = this.msToSamples(playbackBufferCeilingMs);
    this.reserveStep = this.msToSamples(VOICE_AUDIO_LIMITS.captureBlockMs);
    // Leave headroom for the packet that completes the fill.
    this.maxReserve = this.ceilingSamples - maxPacketSamples;
    this.policy = playbackPreferencePolicy(preference);
    this.reserveSamples = this.msToSamples(this.policy.initialMs);
    this.clockTolerance = Math.ceil((renderQuantumFrames * sampleRateHz) / context.sampleRate);
    this.bufferHistory = new PlaybackBufferHistory(sampleRateHz);
  }

  setPreference(preference: number): void {
    const policy = playbackPreferencePolicy(preference);
    const delta = this.msToSamples(policy.initialMs - this.policy.initialMs);
    this.reserveSamples = Math.min(
      this.maxReserve,
      Math.max(this.msToSamples(policy.minimumMs), this.reserveSamples + delta),
    );
    this.policy = policy;
  }

  bufferSnapshot(): PlaybackBufferState {
    const now = this.nowSample();
    this.recordBuffer(now);
    const targetMs = this.samplesToMs(this.targetSamples());
    if (this.endSample !== undefined && this.endSample > now) {
      return { phase: 'playing', targetMs, range: this.bufferHistory.snapshot(now) };
    }
    if (this.primed || this.waitingSamples > 0) {
      return { phase: 'buffering', targetMs, range: this.bufferHistory.snapshot(now) };
    }
    return { phase: 'idle', targetMs };
  }

  /** Returns false on overflow, with every unplayed source already stopped. */
  push(pcm: Uint8Array): boolean {
    const now = this.nowSample();
    this.recordBuffer(now);
    this.prune(now);
    // The device-clock conversion can differ by a few floating-point bits at an exact boundary.
    const clockRounding = Math.max(1, now) * Number.EPSILON * 4;
    if (this.endSample !== undefined && this.endSample + clockRounding < now) {
      const elapsed = now - this.endSample;
      this.endSample = undefined;
      if (this.primed) {
        this.underruns++;
        this.noteUnderrun?.(this.samplesToMs(elapsed));
        this.primed = false;
        this.reserveSamples = Math.min(this.maxReserve, this.reserveSamples + this.reserveStep);
        this.resetSegment();
      }
    }

    const incoming = pcm.byteLength / VOICE_AUDIO_LIMITS.sampleBytes;
    const start = this.nextStart(now);
    this.observeDelivery(now, incoming);
    const delay =
      this.primed && this.pacedSamples >= this.msToSamples(pacedDeliveryMs)
        ? this.smoothDelay(start - (this.sourceOrigin + this.sourcePosition), incoming)
        : undefined;
    const rate = this.primed ? this.correctRate(delay, incoming) : 1;
    if (start - now + this.waitingSamples + incoming / rate > this.ceilingSamples) {
      this.clear();
      this.droppedFrames++;
      return false;
    }

    if (this.primed) {
      this.schedule(pcm, start, rate);
      this.rate = rate;
      this.filteredDelay = delay;
      return true;
    }

    this.waiting.push(pcm);
    this.waitingSamples += incoming;
    if (this.waitingSamples < this.targetSamples()) return true;

    this.drainWaiting(now);
    this.primed = true;
    return true;
  }

  finishSegment(): void {
    const now = this.nowSample();
    this.recordBuffer(now);
    this.drainWaiting(now);
    this.primed = false;
    this.resetSegment();
  }

  clear(): void {
    const now = this.nowSample();
    this.recordBuffer(now);
    this.prune(now);
    this.droppedFrames += this.waiting.length + this.scheduled.size;
    this.waiting = [];
    this.waitingSamples = 0;
    this.endSample = undefined;
    this.primed = false;
    this.resetSegment();
    for (const { node } of this.scheduled) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    this.scheduled.clear();
  }

  private drainWaiting(now: number): void {
    for (const pcm of this.waiting) this.schedule(pcm, this.nextStart(now), 1);
    this.waiting = [];
    this.waitingSamples = 0;
  }

  private nextStart(now: number): number {
    return Math.max(this.endSample ?? now, now);
  }

  private smoothDelay(delay: number, samples: number): number {
    // Weight by audio duration so splitting the same speech into smaller packets does not accelerate the filter.
    const previous = this.filteredDelay ?? delay;
    const weight = -Math.expm1(-samples / this.msToSamples(delaySmoothingMs));
    return previous + (delay - previous) * weight;
  }

  private correctRate(delay: number | undefined, samples: number): number {
    const error = delay === undefined ? 0 : delay - this.targetSamples();
    const magnitude = Math.max(0, Math.abs(error) - this.clockTolerance);
    const desired =
      1 + Math.sign(error) * maxRateCorrection * Math.min(1, magnitude / this.msToSamples(fullCorrectionErrorMs));
    const step = (maxRateCorrection * samples) / this.msToSamples(fullRateRampMs);
    // AudioParam stores a float. Use that same value to place the next block at this block's actual rate.
    return Math.fround(Math.max(this.rate - step, Math.min(this.rate + step, desired)));
  }

  private observeDelivery(at: number, samples: number): void {
    const previous = this.previousDelivery;
    this.previousDelivery = { at, samples };
    if (!previous) {
      this.sourceOrigin = at;
      return;
    }
    this.observeSourceClock(at, previous);

    // The link already validated contiguous source positions. Each previous packet's
    // duration is the corresponding advance on that source timeline.
    const elapsed = Math.floor(at) - Math.floor(previous.at);
    const variation = elapsed - previous.samples;
    this.phaseLag = Math.min(this.maxReserve, Math.max(0, this.phaseLag + variation));
    const needed = this.phaseLag + this.reserveStep;
    if (needed <= this.reserveSamples) this.lateObservations = 0;
    else if (variation > this.clockTolerance && ++this.lateObservations >= this.policy.riseObservations) {
      this.reserveSamples = Math.min(this.maxReserve, needed, this.reserveSamples + this.reserveStep);
      this.lateObservations = 0;
    }

    // Release reserve gradually after actual, normally paced audio. A pause or a
    // burst of packets does not accumulate stable delivery.
    this.stableSamples =
      elapsed > 0 && Math.abs(variation) <= this.clockTolerance ? this.stableSamples + previous.samples : 0;
    if (this.stableSamples >= this.sampleRateHz * this.policy.stableSeconds) {
      this.reserveSamples = Math.max(this.msToSamples(this.policy.minimumMs), this.reserveSamples - this.reserveStep);
      this.phaseLag = 0;
      this.lateObservations = 0;
      this.stableSamples = 0;
    }
  }

  private observeSourceClock(at: number, previous: { at: number; samples: number }): void {
    this.sourcePosition += previous.samples;
    const transit = at - this.sourcePosition;
    const variation = at - previous.at - previous.samples;
    const tolerance = Math.max(this.clockTolerance, previous.samples * cadenceTolerance);
    this.fastArrivals = variation < -tolerance ? Math.min(this.fastArrivals + 1, burstObservations) : 0;
    if (this.fastArrivals >= burstObservations) {
      // Generated or batched audio can advance its source timeline much faster than real time.
      // Discard that origin and require a new stretch of paced delivery before adjusting speed.
      this.sourceOrigin = transit;
      this.pacedSamples = 0;
      this.filteredDelay = undefined;
      return;
    }
    this.sourceOrigin = Math.min(this.sourceOrigin, transit);
    if (Math.abs(variation) <= tolerance) {
      this.pacedSamples = Math.min(this.msToSamples(pacedDeliveryMs), this.pacedSamples + previous.samples);
    }
  }

  private resetSegment(): void {
    this.rate = 1;
    this.filteredDelay = undefined;
    this.sourcePosition = 0;
    this.pacedSamples = 0;
    this.fastArrivals = 0;
    this.previousDelivery = undefined;
    this.phaseLag = 0;
    this.lateObservations = 0;
    this.stableSamples = 0;
  }

  private nowSample(): number {
    return this.context.currentTime * this.sampleRateHz;
  }

  private targetSamples(): number {
    return Math.min(this.maxReserve, this.reserveSamples + this.msToSamples(this.policy.marginMs));
  }

  private msToSamples(ms: number): number {
    return (ms * this.sampleRateHz) / 1000;
  }

  private samplesToMs(samples: number): number {
    return (samples * 1000) / this.sampleRateHz;
  }

  private recordBuffer(now: number): void {
    if (this.endSample !== undefined) this.bufferHistory.record(this.lastSample, now, this.endSample);
    this.lastSample = now;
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

  private schedule(pcm: Uint8Array, start: number, rate: number): void {
    const count = pcm.byteLength / VOICE_AUDIO_LIMITS.sampleBytes;
    const buffer = this.context.createBuffer(1, count, this.sampleRateHz);
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < count; index++) {
      samples[index] = view.getInt16(index * VOICE_AUDIO_LIMITS.sampleBytes, true) / 32768;
    }

    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.playbackRate.value = rate;
    const block = { node, endSample: start + count / rate };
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
