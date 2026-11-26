import { expect, it, vi } from 'vitest';
import { PipecatLiveAdapter } from './pipecat-live-adapter';
import { WorkRoutingService } from './work-routing.service';
import { HistorySnapshots } from '../threads/history-snapshots';
import { HistoryCursorStore } from '../threads/history-cursors';

it('orders synchronous profile ingress while the preceding event awaits persistence', async () => {
  let listener!: (raw: Buffer, binary: boolean) => void, release!: () => void;
  const persisted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const socket = {
    signal: new AbortController().signal,
    listen: (callback: typeof listener) => {
      listener = callback;
    },
    close: vi.fn(),
  };
  const adapter = new PipecatLiveAdapter(
    { credential: async () => 'private', assertCurrent: () => undefined } as any,
    { connectProfile: async () => socket } as any,
    'speech',
  ) as any;
  adapter.send = async () => undefined;
  const received: string[] = [];
  adapter.receive = async (value: string) => {
    received.push(value);
    if (value === 'ready') await persisted;
  };
  await adapter.start({ session: {}, historySnapshot: {}, effectiveConfig: { profileId: 'fake' } });
  listener(Buffer.from(JSON.stringify('ready')), false);
  listener(Buffer.from(JSON.stringify('transcript')), false);
  await Promise.resolve();
  expect(received).toEqual(['ready']);
  release();
  await adapter.receives;
  expect(received).toEqual(['ready', 'transcript']);
});

it('rechecks runtime validity after an awaited profile reply before writing bytes', async () => {
  let current = true,
    release!: () => void;
  const prepared = new Promise<void>((resolve) => {
    release = resolve;
  });
  const write = vi.fn();
  const adapter = new PipecatLiveAdapter(
    {
      assertCurrent: () => {
        if (!current) throw new Error('stale');
      },
    } as any,
    {} as any,
    'speech',
  ) as any;
  adapter.socket = { write };
  const reply = adapter.send(async () => {
    await prepared;
    return { v: 2, kind: 'workEventsReply', callId: 'call', result: { accepted: false } };
  });
  await Promise.resolve();
  current = false;
  release();
  await expect(reply).rejects.toThrow('stale');
  expect(write).not.toHaveBeenCalled();
});

it('awaits peer eligibility when listing instances', async () => {
  const routing = Object.create(WorkRoutingService.prototype) as any;
  routing.instance = { instanceId: 'local', identity: async () => ({ instanceId: 'local', name: 'Local' }) };
  routing.peers = {
    list: async () => [
      { identity: { instanceId: 'allowed', name: 'Allowed' } },
      { identity: { instanceId: 'denied', name: 'Denied' } },
    ],
    get: async (id: string) => ({ state: id === 'allowed' ? 'active' : 'revoked' }),
  };
  routing.page = async (_call: unknown, _context: unknown, _owner: unknown, items: unknown[]) => ({ items });
  const result = await routing.route({ op: 'listInstances', params: {} }, { allowRemote: true });
  expect(result.items.map((item: { instanceId: string }) => item.instanceId)).toEqual(['local', 'allowed']);
});

it('awaits history authorization again after projecting a page', async () => {
  let revoked = false;
  const ref = { type: 'voice', instanceId: 'instance', voiceChatId: 'chat' } as const;
  const snapshots = new HistorySnapshots(new HistoryCursorStore(Buffer.alloc(32, 3)), () => ({
    patterns: [],
    identity: 'policy',
  }));
  const access = {
    authorize: async () => {
      if (revoked) throw new Error('revoked');
      return { principalId: 'owner', connectionId: 'connection', ownerInstanceId: ref.instanceId };
    },
  };
  const source = {
    read: async () => ({ identity: { session: 'session' }, generation: 0, entries: [] as { id: string }[] }),
    project: async () => {
      revoked = true;
      return [];
    },
  };
  await expect(snapshots.open(access, source, ref, 'getChatHistory', {})).rejects.toThrow('revoked');
});
