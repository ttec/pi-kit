import { VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';

interface ScheduledBlock {
  node: AudioBufferSourceNode;
  endSample: number;
}

export class BrowserVoicePlayback {
  private waiting: Uint8Array[] = [];
  private waitingSamples = 0;
  private scheduled = new Set<ScheduledBlock>();
  private endSample: number | undefined;
  underruns = 0;
  droppedFrames = 0;

  constructor(
    private readonly context: AudioContext,
    private readonly sampleRateHz: number,
  ) {}

  /** Returns false on overflow, with every unplayed source already stopped. */
  push(pcm: Uint8Array): boolean {
    const now = this.nowSample();
    this.prune(now);
    if (this.endSample !== undefined && this.endSample <= now) {
      this.underruns++;
      this.endSample = undefined;
    }

    const incoming = pcm.byteLength / VOICE_AUDIO_LIMITS.sampleBytes;
    const scheduled = this.endSample === undefined ? 0 : this.endSample - now;
    const limit = (this.sampleRateHz * VOICE_AUDIO_LIMITS.playbackQueueMs) / 1000;
    if (scheduled + this.waitingSamples + incoming > limit) {
      this.clear();
      this.droppedFrames++;
      return false;
    }

    this.waiting.push(pcm);
    this.waitingSamples += incoming;
    const start = (this.sampleRateHz * VOICE_AUDIO_LIMITS.playbackStartMs) / 1000;
    if (this.endSample === undefined && this.waitingSamples < start) return true;

    this.endSample ??= Math.ceil(this.context.currentTime * this.sampleRateHz);
    for (const block of this.waiting) this.schedule(block);
    this.waiting = [];
    this.waitingSamples = 0;
    return true;
  }

  clear(): void {
    this.prune(this.nowSample());
    this.droppedFrames += this.waiting.length + this.scheduled.size;
    this.waiting = [];
    this.waitingSamples = 0;
    this.endSample = undefined;
    for (const { node } of this.scheduled) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    this.scheduled.clear();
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
