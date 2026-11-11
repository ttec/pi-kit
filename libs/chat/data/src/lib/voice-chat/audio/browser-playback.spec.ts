import { VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { BrowserVoicePlayback } from './browser-playback';

const rate = VOICE_AUDIO_LIMITS.ratePerDirection.samplesPerSecond;
const pcm = (samples: number): Uint8Array => new Uint8Array(samples * VOICE_AUDIO_LIMITS.sampleBytes);

function player(preference = 0, underrun?: (elapsedMs: number) => void) {
  const output: Float32Array[] = [];
  const nodes: {
    playbackRate: { value: number };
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
      const node = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(), playbackRate: { value: 1 } };
      nodes.push(node);
      return node;
    },
  };
  const playback = new BrowserVoicePlayback(context as unknown as AudioContext, rate, preference, underrun);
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

  it.each([0, 2])('drains a short segment without counting idle as underrun at preference %s', (preference) => {
    const { playback, nodes, arrive } = player(preference);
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

  it('keeps burst delivery at nominal speed and enforces the local two-second ceiling', () => {
    const { playback, nodes } = player();
    for (let block = 0; block < 20; block++) expect(playback.push(pcm(2400))).toBe(true);
    expect(nodes.every((node) => node.playbackRate.value === 1)).toBe(true);
    expect(playback.push(pcm(1))).toBe(false);
    expect(nodes.every((node) => node.stop.mock.calls.length === 1)).toBe(true);
    expect(nodes.every((node) => node.disconnect.mock.calls.length === 1)).toBe(true);
    expect(playback.push(pcm(2400))).toBe(true);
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

  it('shows the exact threshold used to prime, including extra reserve at identical delivery timing', () => {
    const lower = player(-2);
    const balanced = player();
    const stable = player(2);
    for (const [path, threshold] of [
      [lower, 40],
      [balanced, 60],
      [stable, 260],
    ] as const) {
      expect(path.playback.bufferSnapshot().targetMs).toBe(threshold);
      path.arrive(0, (threshold * rate) / 1000 - 1);
      expect(path.nodes).toHaveLength(0);
      path.arrive(0, 1);
      expect(path.nodes).toHaveLength(2);
    }

    for (const path of [balanced, stable]) {
      path.playback.clear();
      path.arrive(0, 1000);
      path.arrive(90, 1000);
    }
    expect(balanced.playback.bufferSnapshot().targetMs).toBe(60);
    expect(stable.playback.bufferSnapshot().targetMs).toBeCloseTo(268.33, 2);
  });

  it('changes the threshold while audio is scheduled and only uses it for a future start', () => {
    const { playback, nodes, arrive } = player();
    arrive(0, 1440);
    playback.setPreference(2);
    expect(playback.bufferSnapshot().targetMs).toBe(260);
    arrive(20);
    expect(nodes.map((node) => node.start.mock.calls[0][0])).toEqual([0, 0.06]);
    expect(nodes.every((node) => !node.stop.mock.calls.length)).toBe(true);
    playback.finishSegment();
    arrive(100, 1440);
    expect(nodes).toHaveLength(2);
  });

  it('releases adaptive reserve earlier toward low latency and later toward stability', () => {
    const lower = player(-2);
    const balanced = player();
    const stable = player(2);
    const paths = [lower, balanced, stable];
    for (let block = 0; block <= 25; block++) for (const path of paths) path.arrive(block * 20);
    expect(paths.map(({ playback }) => playback.bufferSnapshot().targetMs)).toEqual([20, 60, 260]);
    for (let block = 26; block <= 100; block++) for (const path of paths) path.arrive(block * 20);
    expect(paths.map(({ playback }) => playback.bufferSnapshot().targetMs)).toEqual([20, 40, 260]);
    for (let block = 101; block <= 250; block++) for (const path of paths) path.arrive(block * 20);
    expect(paths.map(({ playback }) => playback.bufferSnapshot().targetMs)).toEqual([20, 40, 240]);
  });

  it('caps the effective target with room for a full incoming packet', () => {
    const { playback, arrive, nodes } = player(2);
    for (let fill = 0; fill < 100; fill++) {
      arrive(fill * 4000, 1);
      arrive(fill * 4000 + 3000, 1);
      playback.clear();
    }
    expect(playback.bufferSnapshot().targetMs).toBe(1900);
    for (let block = 0; block < 18; block++) arrive(400_000, 2400);
    arrive(400_000, 2399);
    expect(nodes).toHaveLength(0);
    arrive(400_000, 2400);
    expect(nodes).toHaveLength(20);
  });

  it('measures playable reserve over time and ages history out without counting idle as zero', () => {
    const { playback, context, arrive } = player();
    arrive(0, 2400);
    context.currentTime = 0.04;
    expect(playback.bufferSnapshot()).toMatchObject({
      phase: 'playing',
      range: { minMs: 60, meanMs: 80, maxMs: 100 },
    });
    playback.finishSegment();
    context.currentTime = 0.2;
    expect(playback.bufferSnapshot().phase).toBe('idle');
    expect(playback.bufferSnapshot().range).toBeUndefined();
    arrive(10_400, 1440);
    context.currentTime = 10.42;
    expect(playback.bufferSnapshot()).toMatchObject({
      phase: 'playing',
      range: { minMs: 40, meanMs: 50, maxMs: 60 },
    });
  });

  it('confirms a mid-response gap once and excludes an ordered ending or teardown', () => {
    const underrun = vi.fn();
    const { playback, arrive, context } = player(0, underrun);
    arrive(0, 1440);
    context.currentTime = 0.08;
    expect(playback.bufferSnapshot()).toMatchObject({ phase: 'buffering', range: { minMs: 0, meanMs: 30, maxMs: 60 } });
    arrive(80);
    arrive(100);
    expect(underrun).toHaveBeenCalledExactlyOnceWith(20);
    playback.finishSegment();
    arrive(200, 1920);
    context.currentTime = 0.4;
    playback.clear();
    expect(underrun).toHaveBeenCalledTimes(1);
  });

  it('continues without a gap when audio arrives at the exact end sample', () => {
    const underrun = vi.fn();
    const { nodes, arrive } = player(0, underrun);
    arrive(0, 1440);
    arrive(60, 480);
    expect(nodes[1].start).toHaveBeenCalledWith(0.06);
    expect(underrun).not.toHaveBeenCalled();
  });

  it('smoothly adjusts both directions and keeps rate-adjusted blocks contiguous', () => {
    const high = player();
    high.arrive(0);
    for (let index = 1; index < 26; index++) high.arrive(80 + index * 20);
    expect(high.nodes.at(-1)!.playbackRate.value).toBeCloseTo(1.01, 6);
    for (let index = 1; index < high.nodes.length; index++) {
      const previous = high.nodes[index - 1];
      const current = high.nodes[index];
      const duration = 0.02 / previous.playbackRate.value;
      expect(current.start.mock.calls[0][0]).toBeCloseTo(previous.start.mock.calls[0][0] + duration, 12);
      expect(Math.abs(current.playbackRate.value - previous.playbackRate.value)).toBeLessThanOrEqual(0.001001);
    }
    const fastTail = high.nodes.at(-1)!;
    const boundary = fastTail.start.mock.calls[0][0] + 0.02 / fastTail.playbackRate.value;
    high.arrive(boundary * 1000);
    expect(high.nodes.at(-1)!.start.mock.calls[0][0]).toBeCloseTo(boundary, 12);
    expect(high.playback.underruns).toBe(0);
    for (let index = 0; index < 14; index++) high.arrive(boundary * 1000);
    expect(high.nodes.at(-1)!.playbackRate.value).toBe(1);

    const low = player();
    for (let index = 0; index < 3; index++) low.arrive(index * 20);
    low.playback.setPreference(2);
    for (let index = 3; index < 20; index++) low.arrive(index * 20);
    expect(low.nodes.at(-1)!.playbackRate.value).toBeCloseTo(0.99, 6);
    for (const node of low.nodes) expect(node.playbackRate.value).toBeGreaterThanOrEqual(0.99);
    expect(low.playback.underruns).toBe(0);
  });

  it('uses source phase and ignores late arrivals when choosing the timing reference', () => {
    const timely = player();
    const delayed = player();
    const jittered = player();
    for (let index = 0; index <= 5; index++) timely.arrive(index * 20);
    for (const path of [delayed, jittered]) {
      path.arrive(0);
      for (let index = 1; index <= 6; index++) path.arrive(80 + index * 20);
    }

    // Both probe packets start 40 ms after arrival. The delayed path's
    // schedule is 120 ms behind its best observed source clock instead of 40 ms.
    expect(timely.nodes[5].start.mock.calls[0][0] - 0.1).toBeCloseTo(0.04);
    expect(delayed.nodes[6].start.mock.calls[0][0] - 0.2).toBeCloseTo(0.04);
    expect(timely.nodes[5].playbackRate.value).toBeLessThan(1);
    expect(delayed.nodes[6].playbackRate.value).toBeGreaterThan(1);

    delayed.arrive(220);
    jittered.arrive(230);
    expect(jittered.nodes[7].playbackRate.value).toBe(delayed.nodes[7].playbackRate.value);
  });

  it('returns toward nominal near the current target and starts fresh after ending or rebuffering', () => {
    const { playback, nodes, arrive } = player();
    arrive(0);
    for (let index = 1; index <= 6; index++) arrive(120 + index * 20);
    const fast = nodes.at(-1)!;
    playback.setPreference(1);
    expect(playback.bufferSnapshot().targetMs).toBe(160);
    arrive(260);
    expect(fast.playbackRate.value).toBeGreaterThan(1);
    expect(nodes.at(-1)!.playbackRate.value).toBe(1);
    playback.setPreference(0);
    arrive(280);
    expect(nodes.at(-1)!.playbackRate.value).toBeGreaterThan(1);
    playback.finishSegment();
    for (let index = 0; index < 3; index++) arrive(500 + index * 20);
    expect(nodes.at(-1)!.playbackRate.value).toBe(1);
    expect(playback.underruns).toBe(0);

    for (let index = 3; index <= 5; index++) arrive(500 + index * 20);
    expect(nodes.at(-1)!.playbackRate.value).toBeLessThan(1);
    arrive(800, 1920);
    expect(nodes.at(-1)!.playbackRate.value).toBe(1);
    expect(playback.underruns).toBe(1);
  });
});
