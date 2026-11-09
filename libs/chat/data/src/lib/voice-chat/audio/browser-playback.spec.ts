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
  return { playback, nodes, context, output };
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

  it('counts scheduled output and the arriving packet against 200 ms', () => {
    const { playback, nodes, context } = player();
    expect(playback.push(pcm(2400))).toBe(true);
    expect(playback.push(pcm(2400))).toBe(true);
    expect(playback.push(pcm(1))).toBe(false);
    expect(nodes.every((node) => node.stop.mock.calls.length === 1)).toBe(true);
    expect(nodes.every((node) => node.disconnect.mock.calls.length === 1)).toBe(true);
    expect(playback.push(pcm(2400))).toBe(true);
    context.currentTime = 0.05;
    expect(playback.push(pcm(2400))).toBe(true);
    expect(playback.push(pcm(1200))).toBe(true);
    expect(playback.push(pcm(1))).toBe(false);
  });

  it('counts a drained running queue once and reprimes after exhaustion', () => {
    const { playback, nodes, context } = player();
    playback.push(pcm(1440));
    context.currentTime = 0.061;
    playback.push(pcm(1));
    playback.push(pcm(1));
    expect(playback.underruns).toBe(1);
    expect(nodes).toHaveLength(1);
    playback.clear();
    expect(playback.underruns).toBe(1);
  });
});
