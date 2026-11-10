import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { decodeVoiceAudioFrame, encodeVoiceAudioFrame, type VoiceAudioConnection } from '@pi-kit/protocol';
import { AudioRelay } from './audio-relay';
import type { AudioSocket, AudioWireMessage } from './audio-socket';

const connection: VoiceAudioConnection = {
  connectionId: '11111111-1111-4111-8111-111111111111',
  session: {
    sessionId: '22222222-2222-4222-8222-222222222222',
    generation: 1,
    voiceChatRef: {
      instanceId: '33333333-3333-4333-8333-333333333333',
      voiceChatId: '44444444-4444-4444-8444-444444444444',
    },
  },
  captureEpoch: 0,
  playbackEpoch: 0,
  negotiation: {
    directions: 'duplex',
    framingVersion: 1,
    format: {
      formatVersion: 1,
      codec: 'pcm16le',
      channels: 1,
      sampleRateHz: 24000,
      captureBlockSamples: 480,
      playbackMaxSamples: 2400,
    },
  },
};

function fakeSocket() {
  const sent: AudioWireMessage[] = [];
  let receive: Parameters<AudioSocket['listen']>[0];
  let waiting: Promise<void> | undefined;
  return {
    sent,
    listen(listener: typeof receive) {
      receive = listener;
    },
    async write(messages: readonly AudioWireMessage[], current?: () => void) {
      current?.();
      sent.push(...messages);
      await waiting;
      current?.();
    },
    input(data: AudioWireMessage) {
      receive?.(Buffer.from(data), typeof data !== 'string');
    },
    pause() {
      let resume!: () => void;
      waiting = new Promise<void>((resolve) => {
        resume = resolve;
      });
      return resume;
    },
  };
}

function fixture() {
  const desktop = fakeSocket();
  const sidecar = fakeSocket();
  let live = true;
  const retire = vi.fn(() => relay.stop());
  const current = () => {
    if (!live) throw new Error('Runtime or paired control unavailable.');
  };
  const relay = new AudioRelay(connection, desktop, sidecar, current, retire, current, current, current);
  relay.listen();
  return {
    desktop,
    sidecar,
    relay,
    retire,
    loseAuthority: () => {
      live = false;
    },
  };
}

const packet = (
  direction: 'capture' | 'playback',
  sequence: number,
  streamEpoch: number,
  count: number,
  offset: number,
) =>
  encodeVoiceAudioFrame(
    {
      direction,
      sequence,
      streamEpoch,
      framingVersion: 1,
      sampleCount: count,
      sampleOffset: String(offset),
    },
    new Uint8Array(count * 2),
  );

it('consumes old upstream wire positions silently and assigns fresh downstream positions at commit', async () => {
  const { relay, desktop, sidecar } = fixture();
  try {
    sidecar.input(packet('playback', 0, 0, 1, 0));
    sidecar.input('{"kind":"playbackEnd","version":1,"streamEpoch":0,"sequence":1,"sampleOffset":"1"}');
    expect(relay.interruptPlayback()).toBe(1);
    sidecar.input(packet('playback', 1, 0, 1, 1));
    sidecar.input('{"kind":"playbackEnd","version":1,"streamEpoch":0,"sequence":2,"sampleOffset":"2"}');
    await nextTurn();
    expect(sidecar.sent).toEqual(['{"kind":"advanceEpoch","direction":"playback","streamEpoch":1}']);
    expect(desktop.sent).toEqual([]);
    expect(relay.interruptPlayback()).toBe(1);
    expect(() => sidecar.input('{"kind":"playbackEpochReady","streamEpoch":2}')).toThrow();
    sidecar.input('{"kind":"playbackEpochReady","streamEpoch":1}');
    sidecar.input(packet('playback', 2, 1, 1, 0));
    expect(() =>
      sidecar.input('{"kind":"playbackEnd","version":1,"streamEpoch":1,"sequence":3,"sampleOffset":"0"}'),
    ).toThrow();
    sidecar.input('{"kind":"playbackEnd","version":1,"streamEpoch":1,"sequence":3,"sampleOffset":"1"}');
    expect(() => sidecar.input('{"kind":"playbackEpochReady","streamEpoch":1}')).toThrow();
    await nextTurn();
    expect(desktop.sent).toHaveLength(3);
    expect(JSON.parse(desktop.sent[2] as string)).toEqual({
      kind: 'playbackEnd',
      version: 1,
      streamEpoch: 1,
      sequence: 1,
      sampleOffset: '1',
    });
    expect(decodeVoiceAudioFrame(desktop.sent[1] as Uint8Array).header).toMatchObject({ sequence: 0, streamEpoch: 1 });
    expect(relay.interruptPlayback()).toBe(2);
    await nextTurn();
    expect(desktop.sent).toHaveLength(3);
    sidecar.input('{"kind":"playbackEpochReady","streamEpoch":2}');
    await nextTurn();
    expect(desktop.sent[3]).toBe('{"kind":"advanceEpoch","direction":"playback","streamEpoch":2}');
  } finally {
    relay.stop();
  }
});

it('fences a queued frame before ordered commit as soon as authority is lost', async () => {
  const { desktop, sidecar, loseAuthority, retire } = fixture();
  desktop.input(packet('capture', 0, 0, 480, 0));
  loseAuthority();
  await nextTurn();
  expect(sidecar.sent).toHaveLength(0);
  expect(retire).toHaveBeenCalledOnce();
});

it('clears a pending epoch advance and old audio before a closing connection can commit', async () => {
  const { desktop, sidecar, relay, loseAuthority } = fixture();
  sidecar.input(packet('playback', 0, 0, 1, 0));
  expect(relay.interruptPlayback()).toBe(1);
  loseAuthority();
  relay.stop();
  await nextTurn();
  expect(desktop.sent).toHaveLength(0);
  expect(sidecar.sent).toHaveLength(0);
  expect(() => sidecar.input('{"kind":"playbackEpochReady","streamEpoch":1}')).toThrow();
});

it('counts in-flight playback toward the bound and emits one ordered discontinuity', async () => {
  const { desktop, sidecar, retire, relay } = fixture();
  const resume = desktop.pause();
  try {
    sidecar.input(packet('playback', 0, 0, 2400, 0));
    await nextTurn();
    sidecar.input(packet('playback', 1, 0, 2400, 2400));
    await delay(5);
    sidecar.input(packet('playback', 2, 0, 1, 4800));
    expect(desktop.sent).toHaveLength(1);
    resume();
    await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce());
    expect(desktop.sent).toHaveLength(2);
    expect(JSON.parse(desktop.sent[1] as string)).toEqual({
      kind: 'audioDiscontinuity',
      direction: 'playback',
      streamEpoch: 0,
      code: 'AUDIO_DISCONTINUITY',
    });
  } finally {
    resume();
    relay.stop();
  }
});

it('keeps capture data and its final marker behind the exact ready barrier', async () => {
  const { desktop, sidecar, relay } = fixture();
  try {
    const advance = '{"kind":"advanceEpoch","direction":"capture","streamEpoch":1}';
    const ready = '{"kind":"captureEpochReady","streamEpoch":1}';
    expect(() => sidecar.input(ready)).toThrow('Unexpected capture acknowledgement.');
    desktop.input(advance);
    desktop.input('{"kind":"captureFinal","streamEpoch":1,"sequence":0,"sampleOffset":"0","sampleCount":1}');
    desktop.input(packet('capture', 0, 1, 1, 0));
    await nextTurn();
    expect(sidecar.sent).toEqual([advance]);
    expect(() => desktop.input(ready)).toThrow('Unexpected capture acknowledgement.');
    expect(() => sidecar.input('{"kind":"captureEpochReady","streamEpoch":2}')).toThrow(
      'Unexpected capture acknowledgement.',
    );
    sidecar.input(ready);
    expect(() => sidecar.input(ready)).toThrow('Unexpected capture acknowledgement.');
    await nextTurn();
    expect(sidecar.sent).toHaveLength(3);
    expect(decodeVoiceAudioFrame(sidecar.sent[2] as Uint8Array).header).toMatchObject({ sequence: 0, streamEpoch: 1 });
  } finally {
    relay.stop();
  }
});

it('orders consecutive capture advances and leaves discarded capture without a sidecar sequence', async () => {
  const { desktop, sidecar, relay } = fixture();
  const advance = (streamEpoch: number) => JSON.stringify({ kind: 'advanceEpoch', direction: 'capture', streamEpoch });
  const ready = (streamEpoch: number) => JSON.stringify({ kind: 'captureEpochReady', streamEpoch });
  try {
    desktop.input(advance(1));
    desktop.input(packet('capture', 0, 1, 480, 0));
    desktop.input(advance(2));
    desktop.input(packet('capture', 1, 2, 480, 0));
    await nextTurn();
    expect(sidecar.sent).toEqual([advance(1)]);
    sidecar.input(ready(1));
    await nextTurn();
    expect(sidecar.sent).toEqual([advance(1), advance(2)]);
    sidecar.input(ready(2));
    await nextTurn();
    expect(sidecar.sent).toHaveLength(3);
    expect(decodeVoiceAudioFrame(sidecar.sent[2] as Uint8Array).header).toMatchObject({ sequence: 0, streamEpoch: 2 });
  } finally {
    relay.stop();
  }
});

it('retires a capture barrier at its existing one-second deadline without releasing queued audio', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { desktop, sidecar, relay, retire } = fixture();
  try {
    const advance = '{"kind":"advanceEpoch","direction":"capture","streamEpoch":1}';
    desktop.input(advance);
    desktop.input(packet('capture', 0, 1, 480, 0));
    await nextTurn();
    await vi.advanceTimersByTimeAsync(999);
    expect(retire).not.toHaveBeenCalled();
    expect(sidecar.sent).toEqual([advance]);
    await vi.advanceTimersByTimeAsync(1);
    expect(retire).toHaveBeenCalledOnce();
    sidecar.input('{"kind":"captureEpochReady","streamEpoch":1}');
    expect(sidecar.sent).toEqual([advance]);
  } finally {
    relay.stop();
    vi.useRealTimers();
  }
});

it('forwards only a report for the exact sidecar capture epoch to the current desktop epoch', async () => {
  const { desktop, sidecar, relay, retire } = fixture();
  const advance = (streamEpoch: number) => JSON.stringify({ kind: 'advanceEpoch', direction: 'capture', streamEpoch });
  const report = (streamEpoch: number) =>
    JSON.stringify({
      kind: 'audioDiscontinuity',
      direction: 'capture',
      code: 'AUDIO_DISCONTINUITY',
      streamEpoch,
    });
  try {
    desktop.input(advance(1));
    await nextTurn();
    expect(sidecar.sent).toEqual([advance(1)]);
    sidecar.input('{"kind":"captureEpochReady","streamEpoch":1}');
    expect(relay.interruptPlayback()).toBe(1);
    const playbackAdvance = '{"kind":"advanceEpoch","direction":"playback","streamEpoch":1}';
    desktop.input(advance(2));
    await nextTurn();
    expect(sidecar.sent).toEqual([advance(1), playbackAdvance, advance(2)]);
    expect(() => sidecar.input(report(0))).toThrow('stale');
    expect(() => sidecar.input(report(2))).toThrow('stale');
    sidecar.input(report(1));
    sidecar.input('{"kind":"captureEpochReady","streamEpoch":2}');
    sidecar.input('{"kind":"playbackEpochReady","streamEpoch":1}');
    await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce());
    expect(desktop.sent.map((value) => JSON.parse(String(value)))).toEqual([JSON.parse(report(2))]);
    expect(sidecar.sent).toEqual([advance(1), playbackAdvance, advance(2)]);
  } finally {
    relay.stop();
  }
});
