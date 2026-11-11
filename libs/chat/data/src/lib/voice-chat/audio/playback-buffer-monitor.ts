import { readStorage, writeStorage } from '@pi-kit/data-access';
import { VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';

export const playbackPreferenceLimit = 2;
export const playbackBufferCeilingMs = 2000;
const preferenceKey = 'pi-kit.voice-playback-preference';
const underrunWindowMs = 10 * 60 * 1000;

export interface PlaybackBufferRange {
  minMs: number;
  meanMs: number;
  maxMs: number;
}

export interface PlaybackBufferState {
  phase: 'idle' | 'buffering' | 'playing' | 'connection-lost';
  targetMs: number;
  range?: PlaybackBufferRange;
}

export interface PlaybackBufferSnapshot extends PlaybackBufferState {
  preference: number;
  underruns: number;
}

interface PlaybackBufferSource {
  setPreference(preference: number): void;
  bufferSnapshot(): PlaybackBufferState;
}

export function playbackPreferencePolicy(preference: number) {
  const blockMs = VOICE_AUDIO_LIMITS.captureBlockMs;
  const lowLatency = Math.min(preference, 0) / playbackPreferenceLimit;
  return {
    initialMs: VOICE_AUDIO_LIMITS.playbackStartMs + lowLatency * blockMs,
    minimumMs: (2 + lowLatency) * blockMs,
    marginMs: Math.max(preference, 0) * 5 * blockMs,
    riseObservations: Math.max(1, 2 - preference),
    stableSeconds: preference > 0 ? 2 + 1.5 * preference : 2 + 0.75 * preference,
  };
}

/** Renderer-local preference and diagnostics for the current browser output path. */
export class PlaybackBufferMonitor {
  private value: number | undefined;
  private owner?: symbol;
  private source?: PlaybackBufferSource;
  private connectionLost = false;
  private underrunTimes: number[] = [];
  private firstUnderrun = 0;

  constructor(private readonly now = () => performance.now()) {}

  get preference(): number {
    if (this.value !== undefined) return this.value;
    const value = Number(readStorage(preferenceKey, 'controller'));
    return (this.value = this.validPreference(value) ? value : 0);
  }

  setPreference(preference: number): void {
    if (!this.validPreference(preference) || this.preference === preference) return;
    this.value = preference;
    this.source?.setPreference(preference);
    writeStorage(preferenceKey, String(preference), 'controller');
  }

  attach(source: PlaybackBufferSource): (connectionLost?: boolean) => void {
    const owner = (this.owner = Symbol());
    this.source = source;
    this.connectionLost = false;
    source.setPreference(this.preference);
    return (connectionLost = false) => {
      if (this.owner !== owner) return;
      this.source = undefined;
      this.connectionLost = connectionLost;
      if (!connectionLost) this.owner = undefined;
    };
  }

  noteUnderrun(elapsedMs: number): void {
    const now = this.now();
    this.expireUnderruns(now);
    // The next audio packet confirms the gap, but the gap began when the queue emptied.
    if (elapsedMs < underrunWindowMs) this.underrunTimes.push(now - elapsedMs);
  }

  snapshot(): PlaybackBufferSnapshot {
    this.expireUnderruns(this.now());
    const preference = this.preference;
    const policy = playbackPreferencePolicy(preference);
    const state = this.source?.bufferSnapshot() ?? {
      phase: this.connectionLost ? 'connection-lost' : 'idle',
      targetMs: policy.initialMs + policy.marginMs,
    };
    return { ...state, preference, underruns: this.underrunTimes.length - this.firstUnderrun };
  }

  private validPreference(value: number): boolean {
    return Number.isInteger(value) && Math.abs(value) <= playbackPreferenceLimit;
  }

  private expireUnderruns(now: number): void {
    const cutoff = now - underrunWindowMs;
    while (this.underrunTimes[this.firstUnderrun] <= cutoff) this.firstUnderrun++;
    // Each event requires a fresh prime of at least one audio block. Prune on writes
    // as well as reads, so the retained history stays bounded even with the panel closed.
    if (this.firstUnderrun > 0 && this.firstUnderrun * 2 >= this.underrunTimes.length) {
      this.underrunTimes = this.underrunTimes.slice(this.firstUnderrun);
      this.firstUnderrun = 0;
    }
  }
}

export const playbackBufferMonitor = new PlaybackBufferMonitor();
