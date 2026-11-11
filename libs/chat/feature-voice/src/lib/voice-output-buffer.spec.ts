import { TestBed } from '@angular/core/testing';
import { playbackBufferMonitor, type PlaybackBufferSnapshot } from '@pi-kit/chat/data';
import { TranslocoService } from '@pi-kit/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceOutputBuffer } from './voice-output-buffer';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('voice output buffer', () => {
  it('shows playable milliseconds and applies the preference without waiting for the next refresh', () => {
    const state: PlaybackBufferSnapshot = { phase: 'idle', targetMs: 60, underruns: 0, preference: 0 };
    const snapshot = vi.spyOn(playbackBufferMonitor, 'snapshot').mockImplementation(() => ({ ...state }));
    vi.spyOn(playbackBufferMonitor, 'setPreference').mockImplementation((value) => {
      state.preference = value;
      state.targetMs = 260;
    });
    const fixture = TestBed.createComponent(VoiceOutputBuffer);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const slider = root.querySelector('input[type="range"]') as HTMLInputElement;
    expect(root.textContent).toContain('Idle');
    expect(root.textContent).toContain('60 ms');
    expect(root.querySelector('.mean-marker')).toBeNull();
    expect(slider.getAttribute('aria-valuetext')).toBe('Balanced');

    state.phase = 'playing';
    state.range = { minMs: 40, meanMs: 70.5, maxMs: 100 };
    state.underruns = 2;
    snapshot.mockClear();
    slider.value = '2';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    expect(snapshot).toHaveBeenCalledOnce();
    expect(slider.getAttribute('aria-valuetext')).toBe('Stable audio');
    expect(root.querySelector('.buffer-band')).toBeTruthy();
    expect(root.querySelector('.mean-marker')).toBeTruthy();
    expect(Array.from(root.querySelectorAll('dd'), (item) => item.textContent)).toEqual([
      '260 ms',
      '70.5 ms',
      '40 ms',
      '100 ms',
    ]);
    expect(root.textContent).toContain('Buffer underruns in the last 10 minutes: 2');

    const translation = TestBed.inject(TranslocoService);
    translation.setActiveLang('de');
    fixture.detectChanges();
    expect(root.textContent).toContain('70,5 ms');
    expect(slider.getAttribute('aria-valuetext')).toBe('Stabile Wiedergabe');
    translation.setActiveLang('en');
  });

  it('refreshes every quarter-second while visible and stops after hiding or removing the panel', () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const snapshot = vi.spyOn(playbackBufferMonitor, 'snapshot');
    const fixture = TestBed.createComponent(VoiceOutputBuffer);
    fixture.detectChanges();
    snapshot.mockClear();
    vi.advanceTimersByTime(1000);
    expect(snapshot).toHaveBeenCalledTimes(4);

    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(1000);
    expect(snapshot).toHaveBeenCalledTimes(4);

    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(snapshot).toHaveBeenCalledTimes(5);
    fixture.destroy();
    vi.advanceTimersByTime(1000);
    expect(snapshot).toHaveBeenCalledTimes(5);
  });
});
