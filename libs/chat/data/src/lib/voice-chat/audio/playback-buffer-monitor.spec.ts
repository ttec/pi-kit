import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaybackBufferMonitor } from './playback-buffer-monitor';

afterEach(() => vi.unstubAllGlobals());

describe('playback buffer monitor', () => {
  it('expires gaps ten minutes after depletion even if they are confirmed later', () => {
    let time = 100;
    const monitor = new PlaybackBufferMonitor(() => time);
    monitor.noteUnderrun(25);
    time = 250;
    monitor.noteUnderrun(0);
    time = 600_074;
    expect(monitor.snapshot().underruns).toBe(2);
    time++;
    expect(monitor.snapshot().underruns).toBe(1);
    time = 600_250;
    expect(monitor.snapshot().underruns).toBe(0);
  });

  it('persists a validated preference and immediately updates the current output path', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    const monitor = new PlaybackBufferMonitor();
    const setPreference = vi.fn();
    expect(monitor.snapshot()).toMatchObject({ preference: 0, phase: 'idle', targetMs: 60 });
    const detach = monitor.attach({ setPreference, bufferSnapshot: () => ({ phase: 'playing', targetMs: 80 }) });
    expect(setPreference).toHaveBeenLastCalledWith(0);
    monitor.setPreference(2);
    monitor.setPreference(99);
    expect(setPreference).toHaveBeenLastCalledWith(2);
    expect(monitor.snapshot()).toMatchObject({ preference: 2, phase: 'playing', targetMs: 80 });
    expect(new PlaybackBufferMonitor().snapshot()).toMatchObject({ preference: 2, targetMs: 260 });
    detach(true);
    expect(monitor.snapshot()).toMatchObject({ phase: 'connection-lost', underruns: 0 });
    detach();
    expect(monitor.snapshot()).toMatchObject({ phase: 'idle', underruns: 0 });
  });
});
