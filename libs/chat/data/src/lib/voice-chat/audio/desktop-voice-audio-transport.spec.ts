import { createTypedClient } from '@pi-kit/api';
import {
  VOICE_AUDIO_LIMITS,
  VOICE_AUDIO_STREAM_PATH,
  VoiceAudioConnectionSchema,
  type VoiceAudioStreamControl,
} from '@pi-kit/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { createDesktopVoiceAudioConnector } from './desktop-voice-audio-transport';
import { BrowserVoiceAudio } from './voice-audio-adapter';

const origin = 'http://127.0.0.1:39000';
const endpoint = 'ws://127.0.0.1:39000' + VOICE_AUDIO_STREAM_PATH;
const handle = 'a'.repeat(64);
const grant = 'b'.repeat(64);
const connection = VoiceAudioConnectionSchema.parse({
  connectionId: '71312cf3-8bc1-4aac-b750-723ad3093ac9',
  session: {
    sessionId: 'ed3b0274-97ab-41ec-8e2e-60abca97abb4',
    generation: 1,
    voiceChatRef: {
      instanceId: '76519fa3-c3e6-492b-b6dd-b912a2b917da',
      voiceChatId: 'b6778dc1-c3a8-4d0b-be52-4d1d72885a5f',
    },
  },
  negotiation: {
    directions: 'duplex',
    framingVersion: 1,
    format: {
      formatVersion: 1,
      codec: 'pcm16le',
      sampleRateHz: 24_000,
      channels: 1,
      captureBlockSamples: 480,
      playbackMaxSamples: 2400,
    },
  },
  captureEpoch: 0,
  playbackEpoch: 0,
});
const session = connection.session;

function fixture(overrides: { endpoint?: string; expiresAtMs?: number } = {}) {
  const sockets: Socket[] = [];
  const requests: { path: string; body: unknown }[] = [];
  class Socket extends EventTarget {
    static readonly OPEN = 1;
    readyState = 0;
    bufferedAmount = 0;
    binaryType = 'blob';
    send = vi.fn<(message: string | Uint8Array) => void>();
    close = vi.fn(() => {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    });

    constructor(readonly url: string) {
      super();
      sockets.push(this);
    }

    open(): void {
      this.readyState = Socket.OPEN;
      this.dispatchEvent(new Event('open'));
    }

    receive(data: string | ArrayBuffer): void {
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
  }
  vi.stubGlobal('WebSocket', Socket);
  const client = createTypedClient(async (path, init) => {
    requests.push({ path, body: JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) });
    if (path.endsWith('/grant'))
      return Response.json({
        grant,
        endpoint,
        expiresAtMs: Date.now() + 30_000,
        negotiation: connection.negotiation,
        ...overrides,
      });
    return Response.json({ streamEpoch: 1 });
  });
  const connect = createDesktopVoiceAudioConnector({ client, backendUrl: async () => origin, surfaceHandle: handle });
  const controller = new AbortController();
  const admit = async () => {
    const admission = connect(session, controller.signal);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0].open();
    sockets[0].receive(JSON.stringify(connection));
    return admission;
  };
  return { sockets, requests, connect, controller, admit };
}

afterEach(() => vi.unstubAllGlobals());

it.each(['held capture', 'idle socket', 'owner end'] as const)(
  'orders local discontinuity with %s after immediate device disposal',
  async (scenario) => {
    vi.useFakeTimers();
    const f = fixture();
    const stop = vi.fn();
    const release = vi.fn();
    const closeContext = vi.fn().mockResolvedValue(undefined);
    const track = Object.assign(new EventTarget(), {
      readyState: 'live',
      enabled: true,
      muted: false,
      stop,
      getSettings: () => ({ sampleRate: 48_000 }),
    });
    const media = Object.assign(new EventTarget(), {
      getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
    });
    const originalMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: media });
    const connectable = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    const ports: { onmessage: ((event: { data: unknown }) => void) | null }[] = [];
    vi.stubGlobal(
      'AudioContext',
      class {
        destination = {};
        sampleRate = 48_000;
        audioWorklet = { addModule: async () => undefined };
        resume = async () => undefined;
        close = closeContext;
        createMediaStreamSource = connectable;
        createGain = () => ({ ...connectable(), gain: { value: 1 } });
      },
    );
    vi.stubGlobal(
      'AudioWorkletNode',
      class {
        connect = vi.fn();
        disconnect = vi.fn();
        port = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
        constructor() {
          ports.push(this.port);
        }
      },
    );
    const state = vi.fn();
    const connect = vi.fn(f.connect);
    const adapter = new BrowserVoiceAudio({ connect, state, capturePort: { acquire: () => ({ release }) } });
    try {
      const starting = adapter.start(session);
      await vi.advanceTimersByTimeAsync(0);
      const old = f.sockets[0];
      old.open();
      old.receive(JSON.stringify(connection));
      await starting;
      expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'active' }));

      const order: string[] = [];
      old.send.mockImplementation((message) => {
        old.bufferedAmount = 1;
        order.push(typeof message === 'string' ? 'report' : 'capture');
      });
      old.close.mockImplementation(() => {
        old.readyState = 3;
        order.push('close');
      });
      const capture = ports[0].onmessage;
      const prefix = scenario === 'idle socket' ? [] : ['capture'];
      if (scenario !== 'idle socket') {
        const block = VOICE_AUDIO_LIMITS.captureBlockSamples;
        capture?.({ data: { kind: 'block', samples: new Float32Array(block), through: block } });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(prefix);
      capture?.({ data: { kind: 'overflow' } });
      expect(state).toHaveBeenLastCalledWith({ phase: 'reconnect-required', issue: 'audio-discontinuity' });
      expect(connect.mock.calls[0][1].aborted).toBe(true);
      expect(stop).toHaveBeenCalledOnce();
      expect(closeContext).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      if (scenario === 'owner end') {
        adapter.close();
        old.bufferedAmount = 0;
        await vi.advanceTimersByTimeAsync(4);
        expect(order).toEqual([...prefix, 'close']);
        expect(f.requests).toHaveLength(1);
        expect(state).toHaveBeenLastCalledWith({ phase: 'idle' });
        return;
      }
      const reconnecting = adapter.reconnect();
      expect(order).toEqual(prefix);
      expect(f.requests).toHaveLength(1);

      old.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(4);
      expect(order).toEqual([...prefix, 'report']);
      expect(old.send).toHaveBeenLastCalledWith(
        JSON.stringify({
          kind: 'audioDiscontinuity',
          code: 'AUDIO_DISCONTINUITY',
          direction: 'capture',
          streamEpoch: 0,
        }),
      );
      expect(f.requests).toHaveLength(1);
      old.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(4);
      expect(order).toEqual([...prefix, 'report', 'close']);
      expect(f.requests).toHaveLength(2);
      const fresh = f.sockets[1];
      fresh.open();
      fresh.receive(JSON.stringify({ ...connection, connectionId: '44444444-4444-4444-8444-444444444444' }));
      await reconnecting;
      adapter.close();
      expect(fresh.close).toHaveBeenCalledOnce();
    } finally {
      adapter.close();
      if (originalMedia) Object.defineProperty(navigator, 'mediaDevices', originalMedia);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
      vi.useRealTimers();
    }
  },
);

it('uses generated grant and interrupt calls for the exact admitted session, and redeems only on the native socket', async () => {
  const f = fixture();
  const transport = await f.admit();
  try {
    expect(f.sockets[0].url).toBe(endpoint);
    expect(f.sockets[0].binaryType).toBe('arraybuffer');
    expect(f.sockets[0].send.mock.calls).toEqual([[JSON.stringify({ kind: 'redeemAudioGrant', grant })]]);
    expect(f.requests).toEqual([
      { path: '/api/voice-audio/grant', body: { handle, session, negotiation: connection.negotiation } },
    ]);
    const listener = { message: vi.fn(), closed: vi.fn() };
    transport.listen(listener);
    const payload = new Uint8Array([1, 2, 3]);
    f.sockets[0].receive(payload.buffer);
    expect(listener.message).toHaveBeenCalledWith('binary', payload);
    await transport.requestInterruption(f.controller.signal);
    expect(f.requests[1]).toEqual({
      path: '/api/voice-audio/interrupt',
      body: { handle, session, connectionId: connection.connectionId },
    });
  } finally {
    transport.close();
  }
});

it('refuses a different grant endpoint and stale metadata without publishing a transport', async () => {
  const wrong = fixture({ endpoint: endpoint.replace('39000', '39001') });
  await expect(wrong.connect(session, wrong.controller.signal)).rejects.toThrow();
  expect(wrong.sockets).toHaveLength(0);

  const stale = fixture();
  const admission = stale.connect(session, stale.controller.signal);
  const refused = expect(admission).rejects.toThrow();
  await vi.waitFor(() => expect(stale.sockets).toHaveLength(1));
  stale.sockets[0].open();
  stale.sockets[0].receive(JSON.stringify({ ...connection, session: { ...session, generation: 2 } }));
  await refused;
  expect(stale.sockets[0].close).toHaveBeenCalledOnce();
});

it('aborts a pending admission before sending its grant', async () => {
  const f = fixture();
  const admission = f.connect(session, f.controller.signal);
  const refused = expect(admission).rejects.toThrow();
  await vi.waitFor(() => expect(f.sockets).toHaveLength(1));
  f.controller.abort();
  await refused;
  expect(f.sockets[0].send).not.toHaveBeenCalled();
  expect(f.sockets[0].close).toHaveBeenCalledOnce();
});

it('retires a partial capture-final batch on abort without sending the following PCM', async () => {
  const f = fixture();
  const transport = await f.admit();
  const socket = f.sockets[0];
  const writer = new AbortController();
  const final: VoiceAudioStreamControl = {
    kind: 'captureFinal',
    streamEpoch: 0,
    sequence: 0,
    sampleOffset: '0',
    sampleCount: 1,
  };
  const frame = new Uint8Array(VOICE_AUDIO_LIMITS.headerBytes + VOICE_AUDIO_LIMITS.sampleBytes);
  socket.send.mockImplementation(() => {
    socket.bufferedAmount = 1;
  });
  const write = transport.write([final, frame], writer.signal);
  const rejected = expect(write).rejects.toThrow();
  await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
  writer.abort();
  await rejected;
  expect(socket.send.mock.calls.map(([message]) => typeof message)).toEqual(['string', 'string']);
  expect(socket.close).toHaveBeenCalledOnce();
});

it('retires a physical socket when concurrent writes violate the ordered writer contract', async () => {
  const f = fixture();
  const transport = await f.admit();
  const socket = f.sockets[0];
  socket.send.mockImplementation(() => {
    socket.bufferedAmount = 1;
  });
  const frame = new Uint8Array(VOICE_AUDIO_LIMITS.headerBytes + VOICE_AUDIO_LIMITS.sampleBytes);
  const first = expect(transport.write([frame], f.controller.signal)).rejects.toThrow();
  await expect(transport.write([frame], f.controller.signal)).rejects.toThrow();
  await first;
  expect(socket.send).toHaveBeenCalledTimes(2);
  expect(socket.close).toHaveBeenCalledOnce();
});

it('closes once on unexpected ingress and stops sending on the retired connection', async () => {
  const f = fixture();
  const transport = await f.admit();
  const listener = { message: vi.fn(), closed: vi.fn() };
  transport.listen(listener);
  f.sockets[0].receive(new ArrayBuffer(VOICE_AUDIO_LIMITS.maxFrameBytes + 1));
  expect(listener.message).not.toHaveBeenCalled();
  expect(listener.closed).toHaveBeenCalledOnce();
  await expect(transport.write([new Uint8Array(1)], f.controller.signal)).rejects.toThrow();
  expect(f.sockets[0].close).toHaveBeenCalledOnce();
});
