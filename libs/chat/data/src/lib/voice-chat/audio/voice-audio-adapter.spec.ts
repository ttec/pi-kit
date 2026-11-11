import {
  VOICE_AUDIO_FRAMING_VERSION,
  VOICE_AUDIO_LIMITS,
  VoiceAudioConnectionSchema,
  encodeVoiceAudioFrame,
  type SessionRef,
  type VoiceAudioConnection,
  type VoiceAudioHeader,
  type VoiceAudioStreamControl,
} from '@pi-kit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line @nx/enforce-module-boundaries -- The published C-A fixture is generated JSON outside Nx projects.
import audioContract from '../../../../../../../doc/voice/contracts/v1/c-a.schemas.json';
// eslint-disable-next-line @nx/enforce-module-boundaries -- The published connection fixture is generated JSON outside Nx projects.
import fixtures from '../../../../../../../doc/voice/contracts/v1/fixtures.json';
import { VoiceSurfaceCapture } from '../voice-surface-capture';
import { playbackBufferMonitor } from './playback-buffer-monitor';
import { BrowserVoiceAudio, type VoiceAudioTransport, type VoiceAudioTransportEvents } from './voice-audio-adapter';

const initial = VoiceAudioConnectionSchema.parse(
  fixtures.find(({ contract, name }) => contract === 'C-A' && name === 'audio-connection-initial-epochs')?.input,
);
const session = initial.session;
const rate = VOICE_AUDIO_LIMITS.ratePerDirection.samplesPerSecond;
const block = VOICE_AUDIO_LIMITS.captureBlockSamples;
const hold = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
};

function microphone(sampleRate: number) {
  const track = Object.assign(new EventTarget(), {
    readyState: 'live',
    enabled: true,
    muted: false,
    getSettings: () => ({ sampleRate }),
    stop: vi.fn(),
  });
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

function goldenBytes(name: string): Uint8Array {
  const fixture = audioContract.semanticFixtures.find((fixture) => fixture.kind === 'binary' && fixture.name === name);
  if (fixture?.kind !== 'binary' || !fixture.hex || fixture.trailingZeroBytes === undefined)
    throw new Error('The requested C-A vector is missing.');
  const prefix = fixture.hex.match(/../g) ?? [];
  const bytes = new Uint8Array(prefix.length + fixture.trailingZeroBytes);
  prefix.forEach((hex, index) => {
    bytes[index] = Number.parseInt(hex, 16);
  });
  return bytes;
}

function transport(id = initial.connectionId, binding = session) {
  const connection: VoiceAudioConnection = { ...initial, connectionId: id, session: binding };
  let events: VoiceAudioTransportEvents | undefined;
  const link = {
    connection,
    listen: (handlers: VoiceAudioTransportEvents) => {
      events = handlers;
      return vi.fn();
    },
    write: vi.fn<VoiceAudioTransport['write']>().mockResolvedValue(undefined),
    requestInterruption: vi.fn<VoiceAudioTransport['requestInterruption']>().mockResolvedValue(undefined),
    close: vi.fn(),
  };
  const playback = (
    sequence: number,
    offset: number,
    count: number,
    epoch = 0,
    direction: VoiceAudioHeader['direction'] = 'playback',
  ) => {
    const header: VoiceAudioHeader = {
      framingVersion: VOICE_AUDIO_FRAMING_VERSION,
      direction,
      sequence,
      streamEpoch: epoch,
      sampleCount: count,
      sampleOffset: String(offset),
    };
    binary(encodeVoiceAudioFrame(header, new Uint8Array(count * VOICE_AUDIO_LIMITS.sampleBytes)));
  };
  const binary = (bytes: Uint8Array) => events?.message('binary', bytes);
  const control = (message: VoiceAudioStreamControl) =>
    events?.message('control', new TextEncoder().encode(JSON.stringify(message)));
  return { link, playback, binary, control, close: () => events?.closed() };
}

function webAudio() {
  const streams: ReturnType<typeof microphone>[] = [];
  const nodes: MockWorkletNode[] = [];
  const contexts: MockContext[] = [];
  const sources: ReturnType<typeof bufferSource>[] = [];
  const module = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const getUserMedia = vi.fn<MediaDevices['getUserMedia']>(() => {
    const input = microphone(streams.length === 0 ? 44_100 : 48_000);
    streams.push(input);
    return Promise.resolve(input.stream);
  });
  const devices = Object.assign(new EventTarget(), { getUserMedia });
  const connectable = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  const bufferSource = () => ({ ...connectable(), start: vi.fn(), stop: vi.fn(), playbackRate: { value: 1 } });
  class MockContext {
    destination = {};
    currentTime = 0;
    sampleRate = 48_000;
    audioWorklet = { addModule: module };
    resume = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    setSinkId = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
    createMediaStreamSource = connectable;
    createGain = () => ({ ...connectable(), gain: { value: 1 } });
    createBuffer = (_channels: number, count: number) => ({
      getChannelData: () => new Float32Array(count),
    });
    createBufferSource = () => {
      const node = bufferSource();
      sources.push(node);
      return node;
    };
    constructor() {
      contexts.push(this);
    }
  }
  class MockWorkletNode {
    connect = vi.fn();
    disconnect = vi.fn();
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: vi.fn(),
      close: vi.fn(),
    };
    constructor(
      readonly context: MockContext,
      readonly name: string,
      readonly options: AudioWorkletNodeOptions,
    ) {
      nodes.push(this);
    }
    block(count: number = block, through = count, first = 0): void {
      const samples = new Float32Array(count);
      samples[0] = first;
      this.port.onmessage?.({ data: { kind: 'block', samples, through } });
    }
    finish(samples?: number, through?: number): void {
      this.port.onmessage?.({
        data: { kind: 'finished', samples: samples ? new Float32Array(samples) : undefined, through },
      });
    }
  }
  vi.stubGlobal('AudioContext', MockContext);
  vi.stubGlobal('AudioWorkletNode', MockWorkletNode);
  const oldMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
  restorers.push(() => {
    if (oldMedia) Object.defineProperty(navigator, 'mediaDevices', oldMedia);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
  });
  return { contexts, streams, nodes, sources, module, getUserMedia, devices };
}

const restorers: (() => void)[] = [];
afterEach(() => {
  for (const restore of restorers.splice(0)) restore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(available = true) {
  const browser = webAudio();
  const wire = transport();
  const claim = { release: vi.fn() };
  const acquire = vi.fn(() => (available ? claim : undefined));
  const connect = vi
    .fn<(session: SessionRef, signal: AbortSignal) => Promise<VoiceAudioTransport>>()
    .mockResolvedValue(wire.link);
  const state = vi.fn();
  const adapter = new BrowserVoiceAudio({ capturePort: { acquire }, connect, state });
  restorers.push(() => adapter.close());
  return { ...browser, ...wire, claim, acquire, connect, state, adapter };
}

describe('browser voice audio lifecycle', () => {
  it('reports capture readiness only after a real microphone block on the admitted connection', async () => {
    const f = setup();
    await f.adapter.start(session);
    expect(f.state).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'active', captureReady: false }));
    const [tap] = f.nodes;
    f.streams[0].track.muted = true;
    tap.block();
    expect(f.state).toHaveBeenLastCalledWith(expect.objectContaining({ captureReady: false }));
    f.streams[0].track.muted = false;
    tap.block(block, block * 2);
    expect(f.state).toHaveBeenLastCalledWith(expect.objectContaining({ captureReady: true }));
    const publications = f.state.mock.calls.length;
    tap.block(block, block * 3);
    expect(f.state).toHaveBeenCalledTimes(publications);
    f.adapter.setMicMuted(true);
    expect(f.state).toHaveBeenLastCalledWith(expect.objectContaining({ captureReady: false }));
    f.adapter.close();
  });

  it('plays local cues on the output context and holds only that context for a confirmed end cue', async () => {
    vi.useFakeTimers();
    const f = setup();
    await f.adapter.start(session);
    f.adapter.playCue('ready');
    expect(f.sources[0].connect).toHaveBeenCalledWith(f.contexts[0].destination);
    expect(f.sources[0].start).toHaveBeenCalledOnce();
    expect(f.link.write).not.toHaveBeenCalled();
    f.adapter.setPlaybackMuted(true);
    f.adapter.playCue('mute');
    expect(f.sources[0].stop).toHaveBeenCalledOnce();
    expect(f.sources).toHaveLength(1);
    f.adapter.setPlaybackMuted(false);

    const flushed = f.adapter.flushCapture();
    f.nodes[0].finish();
    await expect(flushed).resolves.toBe(true);
    const finish = f.adapter.takeEndCue();
    f.adapter.close();
    expect(f.streams[0].track.stop).toHaveBeenCalledOnce();
    expect(f.link.close).toHaveBeenCalledOnce();
    expect(f.contexts[0].close).not.toHaveBeenCalled();
    expect(f.sources).toHaveLength(1);
    finish?.(true);
    expect(f.sources[1].start).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.contexts[0].close).toHaveBeenCalledOnce();
  });

  it('borrows one live reservation across real adapter reconnect and retires only its own claim', async () => {
    const browser = webAudio();
    const surface = new VoiceSurfaceCapture();
    const reservation = surface.reserveLive()!;
    const scope = reservation.prepareAudio()!;
    const initialLink = transport();
    const replacement = transport(crypto.randomUUID());
    const connect = vi.fn().mockResolvedValueOnce(initialLink.link).mockResolvedValueOnce(replacement.link);
    const state = vi.fn();
    const adapter = new BrowserVoiceAudio({ capturePort: scope, connect, state });
    restorers.push(() => adapter.close());

    await adapter.start(session);
    expect(browser.getUserMedia).toHaveBeenCalledTimes(1);
    expect(surface.acquire('dictation')).toBeUndefined();
    expect(scope.acquire('liveVoice')).toBeUndefined();
    initialLink.close();
    expect(browser.streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(surface.acquire('dictation')).toBeUndefined();

    await adapter.reconnect();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(browser.getUserMedia).toHaveBeenCalledTimes(2);
    expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'active' }));
    scope.release();
    expect(reservation.prepareAudio()).toBeUndefined();
    adapter.close();
    expect(browser.streams[1].track.stop).toHaveBeenCalledTimes(1);
    expect(surface.acquire('dictation')).toBeUndefined();
    reservation.release();
    const successor = surface.reserveLive()!;
    const successorScope = successor.prepareAudio()!;
    const successorLoan = successorScope.acquire('liveVoice');
    expect(successorLoan).toBeDefined();
    reservation.release();
    expect(scope.acquire('liveVoice')).toBeUndefined();
    expect(surface.acquire('dictation')).toBeUndefined();
    successorLoan?.release();
    successor.release();
    expect(surface.acquire('dictation')).toBeDefined();
  });

  it('isolates the next conversation from a late grant under the same outer reservation', async () => {
    const browser = webAudio();
    const surface = new VoiceSurfaceCapture();
    const reservation = surface.reserveLive()!;
    const oldScope = reservation.prepareAudio()!;
    const permission = hold<MediaStream>();
    const oldMicrophone = microphone(44_100);
    browser.getUserMedia.mockReturnValueOnce(permission.promise);
    const oldAdapter = new BrowserVoiceAudio({
      capturePort: oldScope,
      connect: async () => transport().link,
      state: vi.fn(),
    });
    restorers.push(() => oldAdapter.close());
    const opening = oldAdapter.start(session);
    await vi.waitFor(() => expect(browser.getUserMedia).toHaveBeenCalledTimes(1));

    oldScope.release();
    expect(oldScope.acquire('liveVoice')).toBeUndefined();
    expect(reservation.prepareAudio()).toBeUndefined();
    oldAdapter.close();
    await opening;
    expect(oldScope.acquire('liveVoice')).toBeUndefined();
    expect(surface.acquire('dictation')).toBeUndefined();
    const nextScope = reservation.prepareAudio()!;
    const nextSession = { ...session, sessionId: crypto.randomUUID(), generation: session.generation + 1 };
    const nextAdapter = new BrowserVoiceAudio({
      capturePort: nextScope,
      connect: async () => transport(crypto.randomUUID(), nextSession).link,
      state: vi.fn(),
    });
    restorers.push(() => nextAdapter.close());
    await nextAdapter.start(nextSession);
    oldScope.release();
    permission.resolve(oldMicrophone.stream);
    await vi.waitFor(() => expect(oldMicrophone.track.stop).toHaveBeenCalledTimes(1));
    expect(browser.streams[0].track.stop).not.toHaveBeenCalled();
    expect(oldScope.acquire('liveVoice')).toBeUndefined();
    expect(surface.acquire('dictation')).toBeUndefined();
    nextScope.release();
    nextAdapter.close();
    reservation.release();
    const dictation = surface.acquire('dictation');
    expect(dictation).toBeDefined();
    dictation?.release();
  });

  it('acquires before device use and stops a late stream from the cancelled generation only', async () => {
    const fixture = setup();
    const pending = hold<MediaStream>();
    const old = microphone(44_100);
    fixture.getUserMedia.mockReturnValueOnce(pending.promise);
    const starting = fixture.adapter.start(session);
    await vi.waitFor(() => expect(fixture.getUserMedia).toHaveBeenCalledTimes(1));
    expect(fixture.acquire).toHaveBeenCalledWith('liveVoice');
    expect(fixture.acquire.mock.invocationCallOrder[0]).toBeLessThan(fixture.getUserMedia.mock.invocationCallOrder[0]);
    fixture.adapter.close();
    await starting;
    const newWire = transport('44444444-4444-4444-8444-444444444444', {
      ...session,
      generation: session.generation + 1,
    });
    fixture.connect.mockResolvedValueOnce(newWire.link);
    const next = fixture.adapter.start(newWire.link.connection.session);
    await vi.waitFor(() => expect(fixture.connect).toHaveBeenCalledTimes(2));
    expect(fixture.getUserMedia).toHaveBeenCalledTimes(1);
    pending.resolve(old.stream);
    await next;
    expect(old.track.stop).toHaveBeenCalledTimes(1);
    expect(fixture.contexts[0].close).toHaveBeenCalledTimes(1);
    expect(fixture.contexts[1].close).not.toHaveBeenCalled();
    expect(fixture.streams[0].track.stop).not.toHaveBeenCalled();
    expect(fixture.claim.release).toHaveBeenCalledTimes(1);
  });

  it('does not touch devices when the surface is busy and exposes denied access', async () => {
    const busy = setup(false);
    await busy.adapter.start(session);
    expect(busy.contexts).toHaveLength(0);
    expect(busy.getUserMedia).not.toHaveBeenCalled();
    expect(busy.state).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'reconnect-required', issue: 'capture-busy' }),
    );

    const denied = setup();
    denied.getUserMedia.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    await denied.adapter.start(session);
    expect(denied.state).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'reconnect-required', issue: 'device-denied' }),
    );
    expect(denied.claim.release).toHaveBeenCalledTimes(1);
  });

  it('holds producer credit until drain and orders a final marker and remainder before a default-device epoch switch', async () => {
    const fixture = setup();
    await fixture.adapter.start(session);
    const tap = fixture.nodes[0];
    const write = hold<void>();
    fixture.link.write.mockReturnValueOnce(write.promise);
    tap.block(block, block, -32641 / 32768);
    await vi.waitFor(() => expect(fixture.link.write).toHaveBeenCalledTimes(1));
    expect(tap.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'ack' }));
    fixture.devices.dispatchEvent(new Event('devicechange'));
    await vi.waitFor(() => expect(tap.port.postMessage).toHaveBeenCalledWith({ kind: 'finish' }));
    const remainder = block - 1;
    tap.finish(remainder, block + remainder);
    expect(fixture.link.write).toHaveBeenCalledTimes(1);
    write.resolve(undefined);
    await vi.waitFor(() => expect(fixture.nodes).toHaveLength(2));
    const [regular, final, advance] = fixture.link.write.mock.calls.map(([messages]) => messages);
    expect(regular[0]).toEqual(goldenBytes('capture-normal'));
    expect(final[0]).toMatchObject({
      kind: 'captureFinal',
      sequence: 1,
      streamEpoch: 0,
      sampleOffset: String(block),
      sampleCount: remainder,
    });
    expect(final[1]).toEqual(goldenBytes('capture-remainder'));
    expect(advance[0]).toEqual({ kind: 'advanceEpoch', direction: 'capture', streamEpoch: 1 });
    expect(fixture.contexts).toHaveLength(1);
    expect(fixture.contexts[0].setSinkId).toHaveBeenCalledWith('');
    expect(fixture.streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(fixture.nodes[1].options.processorOptions).toMatchObject({ sampleRateHz: rate, blockSamples: block });
    expect(fixture.state).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'active',
        captureRates: { contextHz: 48_000, deviceHz: 48_000 },
      }),
    );
  });

  it('reports the current output and separates connection loss from a playback underrun', async () => {
    const fixture = setup();
    await fixture.adapter.start(session);
    const underruns = playbackBufferMonitor.snapshot().underruns;
    fixture.playback(0, 0, 1440);
    expect(playbackBufferMonitor.snapshot()).toMatchObject({ phase: 'playing', targetMs: 60 });
    fixture.contexts[0].currentTime = 0.08;
    fixture.close();
    expect(playbackBufferMonitor.snapshot()).toMatchObject({ phase: 'connection-lost', underruns });
    fixture.adapter.close();
    expect(playbackBufferMonitor.snapshot()).toMatchObject({ phase: 'idle', underruns });
  });

  it('mutes immediately on request and activates only the backend playback epoch, without skipping a wire sequence', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await fixture.adapter.start(session);
    fixture.playback(0, 0, 1440);
    expect(fixture.sources).toHaveLength(1);
    await fixture.adapter.interruptPlayback();
    expect(fixture.sources[0].stop).toHaveBeenCalledTimes(1);
    fixture.playback(1, 1440, 1440);
    expect(fixture.sources).toHaveLength(1);
    expect(fixture.link.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    fixture.control({ kind: 'advanceEpoch', direction: 'playback', streamEpoch: 1 });
    fixture.playback(2, 0, 480, 1, 'capture');
    fixture.playback(2, 2880, 1440, 0);
    fixture.playback(2, 0, 1440, 1);
    expect(fixture.sources).toHaveLength(2);
  });

  it('coalesces same-epoch interruption requests and immediately mutes a new epoch while a request is pending', async () => {
    const fixture = setup();
    await fixture.adapter.start(session);
    const pending = hold<void>();
    fixture.link.requestInterruption.mockReturnValueOnce(pending.promise);
    fixture.playback(0, 0, 1440);
    const first = fixture.adapter.interruptPlayback();
    const sameEpoch = fixture.adapter.interruptPlayback();
    await vi.waitFor(() => expect(fixture.link.requestInterruption).toHaveBeenCalledTimes(1));
    expect(fixture.sources[0].stop).toHaveBeenCalledTimes(1);

    fixture.control({ kind: 'advanceEpoch', direction: 'playback', streamEpoch: 1 });
    fixture.playback(1, 0, 1440, 1);
    const nextEpoch = fixture.adapter.interruptPlayback();
    expect(fixture.sources[1].stop).toHaveBeenCalledTimes(1);
    expect(fixture.link.requestInterruption).toHaveBeenCalledTimes(1);
    pending.resolve(undefined);
    await Promise.all([first, sameEpoch, nextEpoch]);
    expect(fixture.link.requestInterruption).toHaveBeenCalledTimes(2);
  });

  it('drops a deferred interruption when its physical connection is retired', async () => {
    const fixture = setup();
    await fixture.adapter.start(session);
    const pending = hold<void>();
    fixture.link.requestInterruption.mockReturnValueOnce(pending.promise);
    const first = fixture.adapter.interruptPlayback();
    await vi.waitFor(() => expect(fixture.link.requestInterruption).toHaveBeenCalledTimes(1));
    fixture.control({ kind: 'advanceEpoch', direction: 'playback', streamEpoch: 1 });
    const deferred = fixture.adapter.interruptPlayback();

    fixture.close();
    const replacement = transport('44444444-4444-4444-8444-444444444444');
    fixture.connect.mockResolvedValueOnce(replacement.link);
    await fixture.adapter.reconnect();
    pending.resolve(undefined);
    await Promise.all([first, deferred]);
    expect(fixture.link.requestInterruption).toHaveBeenCalledTimes(1);
    expect(fixture.link.requestInterruption.mock.calls[0][0].aborted).toBe(true);
    expect(replacement.link.requestInterruption).not.toHaveBeenCalled();
  });

  it('reports a real microphone gap for session recovery after accepting silent frames', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await fixture.adapter.start(session);
    for (let n = 1; n <= 3; n++) {
      await vi.advanceTimersByTimeAsync(9000);
      fixture.nodes[0].block(block, n * block);
    }
    fixture.streams[0].track.muted = true;
    await vi.advanceTimersByTimeAsync(9999);
    fixture.nodes[0].block(block, 4 * block);
    expect(fixture.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.connect).toHaveBeenCalledTimes(1);
    expect(fixture.state).toHaveBeenLastCalledWith({ phase: 'reconnect-required', issue: 'missing-frames' });
  });

  it('stops microphone capture and playback independently and applies both mute choices to the next lane', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await fixture.adapter.start(session);
    fixture.nodes[0].block(block, block, 1);
    fixture.adapter.setMicMuted(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.streams[0].track.stop).toHaveBeenCalledOnce();
    expect(fixture.link.write).not.toHaveBeenCalled();
    expect(fixture.connect).toHaveBeenCalledTimes(1);
    fixture.playback(0, 0, 1440);
    expect(fixture.sources).toHaveLength(1);

    fixture.adapter.setPlaybackMuted(true);
    expect(fixture.sources[0].stop).toHaveBeenCalledOnce();
    fixture.playback(1, 1440, 1440);
    expect(fixture.sources).toHaveLength(1);
    fixture.close();
    const replacement = transport('44444444-4444-4444-8444-444444444444');
    fixture.connect.mockResolvedValueOnce(replacement.link);
    await fixture.adapter.reconnect();
    expect(fixture.getUserMedia).toHaveBeenCalledTimes(1);
    replacement.playback(0, 0, 1440);
    expect(fixture.sources).toHaveLength(1);

    fixture.adapter.setMicMuted(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.getUserMedia).toHaveBeenCalledTimes(2);
    fixture.nodes[1].block(block, block, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.link.write.mock.calls.at(-1)?.[0][0]).toBeInstanceOf(Uint8Array);
    replacement.playback(1, 1440, 1440);
    expect(fixture.sources).toHaveLength(1);
    fixture.adapter.setPlaybackMuted(false);
    replacement.playback(2, 2880, 1440);
    expect(fixture.sources).toHaveLength(2);
  });

  it('times out a pending device request without issuing a second microphone request', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    const pending = hold<MediaStream>();
    const late = microphone(48_000);
    fixture.getUserMedia.mockReturnValueOnce(pending.promise);
    const starting = fixture.adapter.start(session);
    await vi.advanceTimersByTimeAsync(10_000);
    await starting;
    expect(fixture.connect).toHaveBeenCalledTimes(1);
    expect(fixture.getUserMedia).toHaveBeenCalledTimes(1);
    expect(fixture.state).toHaveBeenLastCalledWith({ phase: 'reconnect-required', issue: 'device-unavailable' });
    pending.resolve(late.stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.track.stop).toHaveBeenCalledTimes(1);
    expect(fixture.nodes).toHaveLength(0);
  });

  it.each([false, true])(
    'serializes native microphone requests across lanes (stop before settlement: %s)',
    async (stop) => {
      vi.useFakeTimers();
      const fixture = setup();
      const pending = hold<MediaStream>();
      const late = microphone(48_000);
      fixture.getUserMedia.mockReturnValueOnce(pending.promise);
      const starting = fixture.adapter.start(session);
      await vi.advanceTimersByTimeAsync(10_000);
      await starting;
      const replacement = transport('44444444-4444-4444-8444-444444444444');
      fixture.connect.mockResolvedValueOnce(replacement.link);
      const retry = fixture.adapter.reconnect();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fixture.connect).toHaveBeenCalledTimes(2);
      expect(fixture.getUserMedia).toHaveBeenCalledTimes(1);
      if (stop) {
        fixture.adapter.close();
        await retry;
      }
      pending.resolve(late.stream);
      await retry;
      await vi.advanceTimersByTimeAsync(0);
      expect(late.track.stop).toHaveBeenCalledOnce();
      expect(fixture.getUserMedia).toHaveBeenCalledTimes(stop ? 1 : 2);
      expect(fixture.nodes).toHaveLength(stop ? 0 : 1);
    },
  );

  it('discards a final remainder and stops the scheduled output when the owner revokes admission', async () => {
    const fixture = setup();
    await fixture.adapter.start(session);
    fixture.binary(goldenBytes('playback-frame-maximum'));
    const tap = fixture.nodes[0];
    const late = tap.port.onmessage!;
    const finishing = fixture.adapter.flushCapture();
    fixture.adapter.close();
    late({ data: { kind: 'finished', samples: new Float32Array(9), through: 9 } });
    await expect(finishing).resolves.toBe(false);
    expect(fixture.link.write).not.toHaveBeenCalled();
    expect(fixture.sources[0].stop).toHaveBeenCalledTimes(1);
    expect(tap.port.close).toHaveBeenCalledTimes(1);
    expect(fixture.streams[0].track.stop).toHaveBeenCalledTimes(1);
    expect(fixture.claim.release).toHaveBeenCalledTimes(1);
  });

  it('reports a capture overflow on the old connection before coalesced retries obtain a fresh admission', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await fixture.adapter.start(session);
    const tap = fixture.nodes[0];
    const pending = hold<void>();
    const reporting = hold<void>();
    const order: string[] = [];
    fixture.link.write.mockReturnValueOnce(pending.promise).mockImplementationOnce(async () => {
      order.push('discontinuity');
      await reporting.promise;
    });
    fixture.link.close.mockImplementation(() => {
      order.push('retire');
    });
    tap.block();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.link.write).toHaveBeenCalledTimes(1);
    const late = tap.port.onmessage!;
    for (let index = 2; index <= VOICE_AUDIO_LIMITS.captureQueueBlocks; index++) tap.block(block, index * block);
    late({ data: { kind: 'overflow' } });
    late({ data: { kind: 'overflow' } });
    expect(fixture.link.write).toHaveBeenCalledTimes(1);
    expect(fixture.state).toHaveBeenLastCalledWith({ phase: 'reconnect-required', issue: 'audio-discontinuity' });
    expect(fixture.streams[0].track.stop).toHaveBeenCalledTimes(1);
    const fresh = transport('44444444-4444-4444-8444-444444444444');
    fixture.connect.mockImplementationOnce(async () => {
      order.push('admit');
      return fresh.link;
    });
    const first = fixture.adapter.reconnect();
    const second = fixture.adapter.reconnect();
    expect(fixture.connect).toHaveBeenCalledTimes(1);
    expect(fixture.link.write.mock.calls[0][1].aborted).toBe(false);
    pending.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['discontinuity']);
    reporting.resolve(undefined);
    await Promise.all([first, second]);
    expect(order).toEqual(['discontinuity', 'retire', 'admit']);
    expect(fixture.connect).toHaveBeenCalledTimes(2);
    expect(fixture.link.write).toHaveBeenCalledTimes(2);
    expect(fixture.link.write.mock.calls[1][0]).toEqual([
      { kind: 'audioDiscontinuity', code: 'AUDIO_DISCONTINUITY', direction: 'capture', streamEpoch: 0 },
    ]);
    expect(fixture.adapter.metrics()).toMatchObject({ droppedFrames: 10, overflows: 1 });
  });

  it.each(['deadline', 'physical close', 'owner end'] as const)(
    'retires an overflow with a held write on %s without writing a stale report',
    async (exit) => {
      vi.useFakeTimers();
      const fixture = setup();
      await fixture.adapter.start(session);
      const pending = hold<void>();
      fixture.link.write.mockReturnValueOnce(pending.promise);
      const tap = fixture.nodes[0];
      tap.block();
      await vi.advanceTimersByTimeAsync(0);
      const signal = fixture.link.write.mock.calls[0][1];
      tap.port.onmessage?.({ data: { kind: 'overflow' } });
      const fresh = transport('44444444-4444-4444-8444-444444444444');
      fixture.connect.mockResolvedValueOnce(fresh.link);
      const retry = fixture.adapter.reconnect();
      expect(signal.aborted).toBe(false);
      if (exit === 'deadline') {
        await vi.advanceTimersByTimeAsync(999);
        expect(signal.aborted).toBe(false);
        expect(fixture.connect).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
      } else if (exit === 'physical close') {
        fixture.close();
      } else {
        fixture.adapter.close();
      }
      expect(signal.aborted).toBe(true);
      await retry;
      pending.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.link.write).toHaveBeenCalledTimes(1);
      expect(fixture.link.close).toHaveBeenCalledTimes(1);
      expect(fixture.connect).toHaveBeenCalledTimes(exit === 'owner end' ? 1 : 2);
    },
  );

  it('clears a suspended playback queue on overflow and flags three overflows across fresh admissions', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    let wire = { link: fixture.link, playback: fixture.playback, binary: fixture.binary };
    await fixture.adapter.start(session);
    for (let index = 0; index < VOICE_AUDIO_LIMITS.overflowLimit; index++) {
      wire.binary(goldenBytes('playback-frame-maximum'));
      // Keep the original receive credit at its negotiated rate while render time is suspended.
      for (let sequence = 1; sequence < 20; sequence++) {
        await vi.advanceTimersByTimeAsync(100);
        wire.playback(sequence, sequence * 2400, 2400);
      }
      await vi.advanceTimersByTimeAsync(20);
      wire.playback(20, 48_000, 480);
      await vi.advanceTimersByTimeAsync(0);
      expect(wire.link.write.mock.calls[0][0]).toEqual([
        { kind: 'audioDiscontinuity', code: 'AUDIO_DISCONTINUITY', direction: 'playback', streamEpoch: 0 },
      ]);
      expect(fixture.state).toHaveBeenLastCalledWith({ phase: 'reconnect-required', issue: 'audio-discontinuity' });
      const previous = wire;
      wire = transport(`44444444-4444-4444-8444-44444444444${index}`);
      fixture.connect.mockResolvedValueOnce(wire.link);
      await fixture.adapter.reconnect();
      previous.playback(21, 48_480, 2400);
      expect(fixture.sources).toHaveLength(20 * (index + 1));
    }
    expect(fixture.sources.every(({ stop }) => stop.mock.calls.length === 1)).toBe(true);
    expect(fixture.adapter.metrics()).toMatchObject({ overflows: 3, abortMeasurement: true });
  });

  it('reports a disconnected device and recovers locally even while an output switch stalls', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    await fixture.adapter.start(session);
    const sink = hold<void>();
    fixture.contexts[0].setSinkId.mockReturnValueOnce(sink.promise);
    const disconnected = fixture.streams[0].track;
    disconnected.dispatchEvent(new Event('ended'));
    expect(fixture.state).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: 'switching', issue: 'device-lost' }),
    );
    fixture.nodes[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.nodes).toHaveLength(2);
    expect(fixture.contexts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fixture.state).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'active', output: 'unavailable' }));
    fixture.devices.dispatchEvent(new Event('devicechange'));
    fixture.adapter.close();
    const calls = fixture.state.mock.calls.length;
    sink.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.state).toHaveBeenCalledTimes(calls);
    expect(fixture.contexts[0].setSinkId).toHaveBeenCalledTimes(1);
    expect(disconnected.stop).toHaveBeenCalledTimes(1);
    expect(fixture.streams[1].track.stop).toHaveBeenCalledTimes(1);
  });

  it('refreshes the newer default output after the first native selection rejects', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    fixture.link.connection = {
      ...initial,
      captureEpoch: undefined,
      negotiation: { ...initial.negotiation, directions: 'playback' },
    };
    await fixture.adapter.start(session);
    const sink = fixture.contexts[0].setSinkId;
    const pending = hold<void>();
    sink.mockImplementationOnce(async () => {
      await pending.promise;
      throw new Error('Previous output disappeared.');
    });
    fixture.devices.dispatchEvent(new Event('devicechange'));
    fixture.devices.dispatchEvent(new Event('devicechange'));
    expect(sink).toHaveBeenCalledTimes(1);
    pending.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.mock.calls).toEqual([[''], ['']]);
    expect(fixture.state).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'active', output: 'default' }));
    expect(fixture.contexts).toHaveLength(1);
    expect(fixture.connect).toHaveBeenCalledTimes(1);
  });

  it('closes only a late admission and does not acquire a device after a cancelled module load', async () => {
    const fixture = setup();
    const pendingWire = hold<VoiceAudioTransport>();
    const pendingModule = hold<void>();
    fixture.connect.mockReturnValueOnce(pendingWire.promise);
    const first = fixture.adapter.start(session);
    fixture.adapter.close();
    fixture.module.mockReturnValueOnce(pendingModule.promise);
    const second = fixture.adapter.start(session);
    await vi.waitFor(() => expect(fixture.module).toHaveBeenCalledTimes(1));
    const old = transport('44444444-4444-4444-8444-444444444444');
    pendingWire.resolve(old.link);
    await first;
    expect(old.link.close).toHaveBeenCalledTimes(1);
    expect(fixture.link.close).not.toHaveBeenCalled();
    fixture.adapter.close();
    pendingModule.resolve(undefined);
    await second;
    expect(fixture.link.close).toHaveBeenCalledTimes(1);
    expect(fixture.getUserMedia).not.toHaveBeenCalled();
    expect(fixture.contexts.map(({ close }) => close.mock.calls.length)).toEqual([1, 1]);
  });

  it('rejects mismatched generation and controls outside the admitted backend role or budget', async () => {
    vi.useFakeTimers();
    const fixture = setup();
    const mismatch = transport('44444444-4444-4444-8444-444444444444', {
      ...session,
      generation: session.generation + 1,
    });
    fixture.connect.mockResolvedValueOnce(mismatch.link);
    await fixture.adapter.start(session);
    expect(mismatch.link.close).toHaveBeenCalledTimes(1);
    expect(fixture.getUserMedia).not.toHaveBeenCalled();
    await fixture.adapter.reconnect();
    fixture.control({ kind: 'advanceEpoch', direction: 'capture', streamEpoch: 1 });
    expect(fixture.state).toHaveBeenLastCalledWith({ phase: 'reconnect-required', issue: 'protocol-error' });
    const fresh = transport('55555555-5555-4555-8555-555555555555');
    fixture.connect.mockResolvedValueOnce(fresh.link);
    await fixture.adapter.reconnect();
    for (let epoch = 1; epoch <= VOICE_AUDIO_LIMITS.streamControl.messageBurst; epoch++) {
      fresh.control({ kind: 'advanceEpoch', direction: 'playback', streamEpoch: epoch });
    }
    expect(fixture.state).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'active' }));
    fresh.control({
      kind: 'advanceEpoch',
      direction: 'playback',
      streamEpoch: VOICE_AUDIO_LIMITS.streamControl.messageBurst + 1,
    });
    expect(fixture.state).toHaveBeenLastCalledWith({ phase: 'reconnect-required', issue: 'protocol-error' });
  });
});
