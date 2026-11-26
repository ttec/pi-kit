import { expect, it, vi } from 'vitest';
vi.mock('../app/authenticated-request', () => ({ authenticatedRequest: vi.fn() }));
import { authenticatedRequest } from '../app/authenticated-request';
import { HistoryAccessService } from './history-access.service';
import { PeerProxy } from './peer-proxy';

it('awaits saved device grants and rechecks the live request after the lookup', async () => {
  let release!: (grants: unknown[]) => void;
  let current = true;
  vi.mocked(authenticatedRequest).mockReturnValue({
    identity: {
      kind: 'device',
      epoch: 'connection',
      assertion: { deviceId: 'device', grantHash: 'grant', gatewayEpoch: 'gateway' },
    },
    signal: new AbortController().signal,
    assertCurrent: () => {
      if (!current) throw new Error('connection replaced');
    },
  } as never);
  const access = new HistoryAccessService(
    {
      devices: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    } as never,
    {} as never,
  );
  const authorization = access.forRequest({} as never).authorize();
  current = false;
  release([{ id: 'device', cookieHash: 'grant' }]);
  await expect(authorization).rejects.toThrow('connection replaced');
});

it('pins the awaited peer grant and rejects a later changed grant before history publication', async () => {
  const grant = {
    pairId: 'pair',
    revision: 1,
    identity: { instanceId: 'peer', origin: 'https://peer', fingerprint: 'key' },
  };
  const target = vi.fn().mockResolvedValue(grant);
  const proxy = Object.create(PeerProxy.prototype) as PeerProxy;
  Object.assign(proxy, { peers: { target } });
  const recheck = await proxy.pinHistoryOwner('peer');
  await expect(recheck()).resolves.toBeUndefined();
  target.mockResolvedValue({ ...grant, revision: 2 });
  await expect(recheck()).rejects.toThrow('originating instance grant changed');
});
