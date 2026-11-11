import type { PlaybackBufferRange } from './playback-buffer-monitor';

interface BufferBucket {
  index: number;
  min: number;
  max: number;
  integral: number;
  duration: number;
}

const bucketsPerSecond = 4;
const bucketCount = 10 * bucketsPerSecond;

/** Integrates scheduled audio over the last ~10 seconds, excluding time without playable audio. */
export class PlaybackBufferHistory {
  private readonly bucketSize: number;
  private readonly buckets: (BufferBucket | undefined)[] = new Array(bucketCount);

  constructor(private readonly rate: number) {
    this.bucketSize = rate / bucketsPerSecond;
  }

  record(from: number, now: number, scheduledEnd: number): void {
    const end = Math.min(now, scheduledEnd);
    for (let start = Math.max(from, now - this.rate * 10); start < end;) {
      const index = Math.floor(start / this.bucketSize);
      const through = Math.min(end, (index + 1) * this.bucketSize);
      const duration = through - start;
      const max = scheduledEnd - start;
      const min = scheduledEnd - through;
      const integral = ((max + min) / 2) * duration;
      const slot = index % bucketCount;
      const bucket = this.buckets[slot];
      if (bucket?.index === index) {
        bucket.max = Math.max(bucket.max, max);
        bucket.min = Math.min(bucket.min, min);
        bucket.integral += integral;
        bucket.duration += duration;
      } else this.buckets[slot] = { index, min, max, integral, duration };
      start = through;
    }
  }

  snapshot(now: number): PlaybackBufferRange | undefined {
    const oldest = Math.floor(now / this.bucketSize) - bucketCount + 1;
    let min = Infinity;
    let max = 0;
    let integral = 0;
    let duration = 0;
    for (const bucket of this.buckets) {
      if (!bucket || bucket.index < oldest) continue;
      min = Math.min(min, bucket.min);
      max = Math.max(max, bucket.max);
      integral += bucket.integral;
      duration += bucket.duration;
    }
    if (duration) {
      const ms = 1000 / this.rate;
      return { minMs: min * ms, meanMs: (integral / duration) * ms, maxMs: max * ms };
    }
    return undefined;
  }
}
