import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import { EnvironmentSchema, PeerManagerSchema, ThreadSummarySchema, VOICE_CONTRACT_HASHES } from '@pi-kit/protocol';
import { WorkPeerDelivery, WorkPeerUnsupported } from '../agui/work-peer-delivery';
import type { WorkDeliveryHost } from '../agui/work-delivery-host';
import type { WorkDeliveryService } from '../agui/work-delivery.service';
import { authenticateRequest, forwardAuthenticatedRequest } from '../app/authenticated-request';
import { InstanceController } from '../app/instance.controller';
import { workJson } from '../db/work-deliveries.schema';
import { PeerProofs } from '../peers/peer-proofs';
import { z } from 'zod';
import { historyApiFixture, pairHistoryFixtures } from './history-api.fixture';

type Fixture = Awaited<ReturnType<typeof historyApiFixture>>;
const fixtures: Fixture[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) await fixture.close();
});

const get = async (fixture: Fixture, path: string) =>
  await fetch(fixture.url + path, { headers: { authorization: `Bearer ${fixture.config.token}` }, redirect: 'error' });

it('serves workbench admission reads only through the selected reciprocal owner', async () => {
  const addresses = new Map<string, string>();
  const entry = await historyApiFixture('entry', addresses, false, { workbench: true });
  fixtures.push(entry);
  const remote = await historyApiFixture('remote', addresses, false, { workbench: true });
  fixtures.push(remote);
  await pairHistoryFixtures(entry, remote);
  await entry.records.update('thread', { title: 'Entry work' });
  await remote.records.update('thread', { title: 'Remote work' });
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
  const openedAt = (await remote.records.get('thread'))?.lastOpenedAt;
  expect(await list()).toEqual([
    expect.objectContaining({ id: 'thread', instanceId: remote.instances.instanceId, title: 'Remote work' }),
  ]);
  expect((await remote.records.get('thread'))?.lastOpenedAt).toBe(openedAt);
  await remote.records.update('thread', { archived: true });
  expect(await list()).toEqual([]);

  // A still lists B, but revocation on B rejects a fresh scoped identity request.
  await remote.peerRecords.revoke(entry.instances.instanceId, false);
  expect(PeerManagerSchema.parse(await (await get(entry, '/api/instances')).json()).peers[0]?.state).toBe('active');
  expect((await get(entry, prefix + '/api/instance')).ok).toBe(false);
});

it('distinguishes a legacy peer from unavailable delivery and binds each signed operation to one recipient boot', async () => {
  const addresses = new Map<string, string>();
  const entry = await historyApiFixture('work-entry', addresses, false, { workbench: true });
  fixtures.push(entry);
  const remote = await historyApiFixture('work-remote', addresses, false, { workbench: true });
  fixtures.push(remote);
  await pairHistoryFixtures(entry, remote);
  const target = { instanceId: remote.instances.instanceId, threadId: remote.chatRef.threadId };
  const stopAfterAdmission = new Error('fixture admission reached');
  const receiveAndQueue = vi.fn(() => {
    throw stopAfterAdmission;
  });
  const host = { assertAvailable() {}, ownsWorkTarget: () => true } as unknown as WorkDeliveryHost;
  const delivery = { receiveAndQueue } as unknown as WorkDeliveryService;
  const caller = new WorkPeerDelivery(entry.instances, entry.sessions, entry.proofs, entry.proxy, host, delivery);
  const receiver = new WorkPeerDelivery(remote.instances, remote.sessions, remote.proofs, remote.proxy, host, delivery);
  const current = await caller.pin(target.instanceId);
  const postWork = vi.spyOn(entry.proxy, 'workDelivery');

  // Real authenticated GET through the same reciprocal gateway with the baseline response shape.
  await expect(caller.requireCapability(target.instanceId, current)).rejects.toBeInstanceOf(WorkPeerUnsupported);
  expect(postWork).not.toHaveBeenCalled();
  const digest = VOICE_CONTRACT_HASHES.find(({ name }) => name === 'C-D')!.sha256;
  let advertised: unknown = { state: 'ready', version: 1, sha256: '0'.repeat(64), operations: ['peer'] };
  Object.assign(remote.app.get(InstanceController), { workDelivery: { capability: () => advertised } });
  await expect(caller.requireCapability(target.instanceId, current)).rejects.toMatchObject({ status: 503 });
  advertised = { state: 'blocked' };
  await expect(caller.requireCapability(target.instanceId, current)).rejects.toMatchObject({ status: 503 });
  advertised = { state: 'ready', version: 2, sha256: digest, operations: ['peer'] };
  await expect(caller.requireCapability(target.instanceId, current)).resolves.toBeUndefined();
  addresses.delete(remote.identity.origin);
  await expect(caller.requireCapability(target.instanceId, current)).rejects.toThrow('Unknown fixture owner');
  expect(postWork).not.toHaveBeenCalled();
  addresses.set(remote.identity.origin, remote.gatewayUrl);

  const token = await entry.sessions.access(target.instanceId);
  const command = {
    op: 'send' as const,
    actor: 'a'.repeat(64),
    requestId: randomUUID(),
    threadRef: target,
    text: 'Exact fixture text',
    delivery: 'followUp' as const,
  };
  const callId = randomUUID();
  const deadline = Date.now() + 15_000;
  const path = '/api/work-delivery/peer';
  const sign = async (bootId: string) =>
    await entry.proofs.sign({
      aud: target.instanceId,
      purpose: 'work-delivery',
      nonce: callId,
      pairId: (await entry.sessions.active(target.instanceId)).pairId,
      bootId,
      binding: PeerProofs.digest('pi-kit:work-delivery-peer:v2', callId, deadline, workJson(command)),
      relay: false,
    });
  const receive = async (proof: string, received = command) => {
    const ticket = forwardAuthenticatedRequest(
      {
        identity: { kind: 'peer', token },
        signal: new AbortController().signal,
        assertCurrent: async () => {
          await remote.sessions.authorize(token);
        },
      },
      'POST',
      path,
    );
    const request = { method: 'POST', originalUrl: path, headers: ticket.headers } as Request;
    const response = new EventEmitter() as unknown as Response;
    authenticateRequest(request, response, remote.config.token, 'fixture');
    return await receiver.receive(request, { v: 2, callId, deadline, command: received, proof });
  };

  await expect(receive(await sign(randomUUID()))).rejects.toMatchObject({ status: 401 });
  const bootId = await entry.sessions.recipientBootId(target.instanceId);
  expect(bootId).toBe(remote.sessions.bootId);
  const proof = await sign(bootId);
  await expect(receive(proof, { ...command, actor: 'b'.repeat(64) })).rejects.toMatchObject({ status: 401 });
  expect(receiveAndQueue).not.toHaveBeenCalled();
  await expect(receive(proof)).rejects.toBe(stopAfterAdmission);
  await expect(receive(proof)).rejects.toThrow('already used');
  expect(receiveAndQueue).toHaveBeenCalledOnce();

  await remote.peerRecords.revoke(entry.instances.instanceId, false);
  await expect(caller.requireCapability(target.instanceId, current)).rejects.toMatchObject({ status: 403 });
  expect(postWork).not.toHaveBeenCalled();
});
