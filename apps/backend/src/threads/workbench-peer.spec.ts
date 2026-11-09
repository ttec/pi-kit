import { afterEach, expect, it } from 'vitest';
import { EnvironmentSchema, PeerManagerSchema, ThreadSummarySchema } from '@pi-kit/protocol';
import { z } from 'zod';
import { historyApiFixture, pairHistoryFixtures } from './history-api.fixture';

type Fixture = Awaited<ReturnType<typeof historyApiFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) await fixture.close();
});

const get = (fixture: Fixture, path: string) =>
  fetch(fixture.url + path, { headers: { authorization: `Bearer ${fixture.config.token}` }, redirect: 'error' });

it('serves workbench admission reads only through the selected reciprocal owner', async () => {
  const addresses = new Map<string, string>();
  const entry = await historyApiFixture('entry', addresses, false, { workbench: true });
  fixtures.push(entry);
  const remote = await historyApiFixture('remote', addresses, false, { workbench: true });
  fixtures.push(remote);
  pairHistoryFixtures(entry, remote);
  entry.records.update('thread', { title: 'Entry work' });
  remote.records.update('thread', { title: 'Remote work' });
  const prefix = `/api/instances/${remote.instances.instanceId}/proxy`;

  expect((await fetch(entry.url + '/api/instances')).status).toBe(401);
  expect((await fetch(entry.url + prefix + '/api/instance')).status).toBe(401);
  const manager = PeerManagerSchema.parse(await (await get(entry, '/api/instances')).json());
  expect(manager.self.instanceId).toBe(entry.instances.instanceId);
  expect(manager.peers).toEqual([expect.objectContaining({ peerId: remote.instances.instanceId, state: 'active' })]);
  expect(EnvironmentSchema.parse(await (await get(entry, prefix + '/api/instance')).json()).instanceId).toBe(
    remote.instances.instanceId,
  );
  const list = async () => z.array(ThreadSummarySchema).parse(await (await get(entry, prefix + '/api/threads')).json());
  const openedAt = remote.records.get('thread')?.lastOpenedAt;
  expect(await list()).toEqual([
    expect.objectContaining({ id: 'thread', instanceId: remote.instances.instanceId, title: 'Remote work' }),
  ]);
  expect(remote.records.get('thread')?.lastOpenedAt).toBe(openedAt);
  remote.records.update('thread', { archived: true });
  expect(await list()).toEqual([]);

  // A still lists B, but revocation on B rejects a fresh scoped identity request.
  remote.peerRecords.revoke(entry.instances.instanceId, false);
  expect(PeerManagerSchema.parse(await (await get(entry, '/api/instances')).json()).peers[0]?.state).toBe('active');
  expect((await get(entry, prefix + '/api/instance')).ok).toBe(false);
});
