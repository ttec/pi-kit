import { VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { BrowserVoicePlayback } from './browser-playback';

const rate = VOICE_AUDIO_LIMITS.ratePerDirection.samplesPerSecond;
const pcm = (samples: number): Uint8Array => new Uint8Array(samples * VOICE_AUDIO_LIMITS.sampleBytes);

function player() {
  const output: Float32Array[] = [];
  const nodes: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }[] = [];
  const context = {
    currentTime: 0,
    sampleRate: 48_000,
    destination: {},
    createBuffer: (_channels: number, count: number) => {
      const samples = new Float32Array(count);
      output.push(samples);
      return { getChannelData: () => samples };
    },
    createBufferSource: () => {
      const node = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() };
      nodes.push(node);
      return node;
    },
  };
  const playback = new BrowserVoicePlayback(context as unknown as AudioContext, rate);
  const arrive = (ms: number, samples = 480) => {
    context.currentTime = ms / 1000;
    expect(playback.push(pcm(samples))).toBe(true);
  };
  return { playback, nodes, context, output, arrive };
}

describe('browser voice playback', () => {
  it('waits for 60 ms, decodes PCM16LE, and schedules continuous output', () => {
    const { playback, nodes, output } = player();
    const first = pcm(720);
    first.set([0, 128, 255, 127]);
    expect(playback.push(first)).toBe(true);
    expect(nodes).toHaveLength(0);
    expect(playback.push(pcm(720))).toBe(true);
    expect(nodes[0].start).toHaveBeenCalledWith(0);
    expect(nodes[1].start).toHaveBeenCalledWith(0.03);
    expect(Array.from(output[0].subarray(0, 2))).toEqual([-1, 32767 / 32768]);
  });

  it('drains a complete short segment and primes the next segment without counting idle as underrun', () => {
    const { playback, nodes, arrive } = player();
    arrive(0);
    expect(nodes).toHaveLength(0);
    playback.finishSegment();
    expect(nodes[0].start).toHaveBeenCalledWith(0);
    arrive(10_000);
    expect(playback.underruns).toBe(0);
    expect(nodes).toHaveLength(1);
    playback.finishSegment();
    expect(nodes[1].start).toHaveBeenCalledWith(10);
  });

  it('counts scheduled output and the arriving packet against the local two-second ceiling', () => {
    const { playback, nodes, context } = player();
    for (let block = 0; block < 20; block++) expect(playback.push(pcm(2400))).toBe(true);
    expect(playback.push(pcm(1))).toBe(false);
    expect(nodes.every((node) => node.stop.mock.calls.length === 1)).toBe(true);
    expect(nodes.every((node) => node.disconnect.mock.calls.length === 1)).toBe(true);
    expect(playback.push(pcm(2400))).toBe(true);
    context.currentTime = 0.05;
    for (let block = 0; block < 19; block++) expect(playback.push(pcm(2400))).toBe(true);
    expect(playback.push(pcm(1200))).toBe(true);
    expect(playback.push(pcm(1))).toBe(false);
  });

  it('counts a drained running queue once and reprimes after exhaustion', () => {
    const { playback, nodes, arrive } = player();
    arrive(0, 1440);
    // A long gap is neither a known segment boundary nor a request for seconds of added reserve.
    for (let block = 0; block < 3; block++) arrive(10_000);
    expect(playback.underruns).toBe(1);
    expect(nodes).toHaveLength(1);
    arrive(10_000);
    expect(nodes).toHaveLength(5);
    expect(nodes[1].start).toHaveBeenCalledWith(10);
    expect(nodes[2].start).toHaveBeenCalledWith(10.02);
    playback.clear();
    expect(playback.underruns).toBe(1);
  });

  it('raises the next prime only after repeated source-relative deficits and keeps it across a clear', () => {
    const { playback, nodes, arrive } = player();
    for (let block = 0; block < 5; block++) arrive(0);
    arrive(60);
    arrive(90);
    arrive(120);
    expect(playback.underruns).toBe(0);
    playback.clear();

    const previous = nodes.length;
    for (let block = 0; block < 3; block++) arrive(140);
    expect(nodes).toHaveLength(previous);
    arrive(140);
    expect(nodes).toHaveLength(previous + 4);
    expect(nodes[previous + 1].start.mock.calls[0][0] - nodes[previous].start.mock.calls[0][0]).toBeCloseTo(0.02);
  });

  it('does not raise on an isolated deficit or reduce the reserve on an idle clock', () => {
    const { playback, nodes, arrive } = player();
    for (let block = 0; block < 5; block++) arrive(0);
    arrive(90);
    arrive(100);
    playback.clear();

    const previous = nodes.length;
    arrive(8000);
    arrive(8000);
    expect(nodes).toHaveLength(previous);
    arrive(8000);
    expect(nodes).toHaveLength(previous + 3);
  });

  it('bounds a reserve increase during a slow initial fill', () => {
    const { nodes, arrive } = player();
    arrive(0);
    arrive(1000);
    arrive(2000);
    expect(nodes).toHaveLength(0);
    arrive(2000);
    expect(nodes).toHaveLength(4);
  });

  it('reduces the target by one block after stable audio and starts fresh paths at 60 ms', () => {
    const { playback, nodes, arrive } = player();
    for (let block = 0; block <= 100; block++) arrive(block * 20);
    playback.clear();
    const previous = nodes.length;
    arrive(2020);
    expect(nodes).toHaveLength(previous);
    arrive(2040);
    expect(nodes).toHaveLength(previous + 2);

    const fresh = player();
    fresh.arrive(0);
    fresh.arrive(20);
    expect(fresh.nodes).toHaveLength(0);
    fresh.arrive(40);
    expect(fresh.nodes).toHaveLength(3);
  });
});
