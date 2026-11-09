import { once } from 'node:events';
import { createHmac, randomUUID } from 'node:crypto';
import WebSocket, { WebSocketServer } from 'ws';
import { expect, it } from 'vitest';
import { VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';
import { AudioSocket, boundedWebSocket, connectSidecarSocket } from './audio-socket';
import { PairedAudioSidecar } from './audio-sidecar';

async function listener() {
  const server = new WebSocketServer({ ...boundedWebSocket, host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test address.');
  return {
    server,
    url: `ws://127.0.0.1:${address.port}/control`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of server.clients) ws.terminate();
        server.close(() => resolve());
      }),
  };
}

it('keeps an open temporary socket owned until explicit handoff', async () => {
  const f = await listener();
  try {
    const abort = new AbortController();
    const socket = await connectSidecarSocket(f.url, 4096, abort.signal);
    abort.abort();
    expect(socket.signal.aborted).toBe(true);
    expect(() => socket.handoff()).toThrow();
    await socket.closed;

    const next = new AbortController();
    const accepted = await connectSidecarSocket(f.url, 4096, next.signal);
    accepted.handoff();
    next.abort();
    expect(accepted.signal.aborted).toBe(false);
    accepted.close();
    await accepted.closed;
  } finally {
    await f.close();
  }
});

it('answers an ordinary native ping and closes after a tiny pre-admission over-budget batch', async () => {
  const f = await listener();
  f.server.on('connection', (ws, request) => {
    new AudioSocket(ws, request.socket);
  });
  const client = new WebSocket(f.url);
  try {
    await once(client, 'open');
    const echoed = once(client, 'pong');
    client.ping('normal');
    expect((await echoed)[0].toString()).toBe('normal');
    const closed = once(client, 'close');
    for (let i = 0; i <= VOICE_AUDIO_LIMITS.nativeControl.messageBurst; i++) client.ping();
    await closed;
  } finally {
    client.terminate();
    await f.close();
  }
});

it('closes and joins a temporary pairing socket when the owner cancels a held ACK', async () => {
  const f = await listener();
  try {
    const processStartId = randomUUID();
    const code = '7b'.repeat(32);
    const { header, domain } = VOICE_AUDIO_LIMITS.pairingProof;
    f.server.on('headers', (headers, request) => {
      const proof = createHmac('sha256', Buffer.from(code, 'hex'))
        .update([domain, f.url, processStartId, request.headers['sec-websocket-key']].join('\n'))
        .digest('hex');
      headers.push(`${header}: ${proof}`);
    });
    let effects = 0;
    const pending = new Promise<{ closed: Promise<void> }>((resolve) => {
      f.server.on('connection', (peer) => {
        const closed = new Promise<void>((done) => peer.once('close', () => done()));
        peer.on('message', () => {
          effects++;
          resolve({ closed });
        });
      });
    });
    const owner = new AbortController();
    const pairing = PairedAudioSidecar.pair(f.url, processStartId, code, owner.signal);
    const rejected = expect(pairing).rejects.toThrow();
    const peer = await pending;
    owner.abort();
    await rejected;
    await peer.closed;
    expect(effects).toBe(1);
  } finally {
    await f.close();
  }
});
