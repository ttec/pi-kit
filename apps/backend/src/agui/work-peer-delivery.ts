import { randomUUID } from 'node:crypto';
import { ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  SendChatMessageParamsSchema,
  VOICE_CONTRACT_HASHES,
  WorkDeliveryEnvironmentSchema,
  WorkDeliveryPeerReplySchema,
  WorkDeliveryPeerRequestSchema,
  type ThreadRef,
  type WorkDeliveryPeerCommand,
  type WorkDeliveryPeerReply,
  type WorkDeliveryPeerRequest,
} from '@pi-kit/protocol';
import type { Request } from 'express';
import { authenticatedRequest } from '../app/authenticated-request';
import { InstanceRepository } from '../db/instance.repository';
import { workHash, workJson, type WorkGuard, type ReceiverScope } from '../db/work-deliveries.schema';
import { PeerProofs } from '../peers/peer-proofs';
import { PeerProxy } from '../peers/peer-proxy';
import { PeerSessions } from '../peers/peer-sessions';
import { WorkDeliveryHost } from './work-delivery-host';
import { WorkDeliveryService } from './work-delivery.service';

const proofLifetime = 15_000;
const proofCapacity = 4096;
const deliveryContract = VOICE_CONTRACT_HASHES.find(({ name }) => name === 'C-D')!;
const binding = (callId: string, deadline: number, command: WorkDeliveryPeerCommand) =>
  PeerProofs.digest('pi-kit:work-delivery-peer:v2', callId, deadline, workJson(command));

export const sameWorkTarget = (a: ThreadRef, b: ThreadRef) =>
  a.instanceId === b.instanceId && a.threadId === b.threadId;

export class WorkPeerUnsupported extends Error {}

@Injectable()
export class WorkPeerDelivery {
  private readonly usedProofs = new Map<string, number>();
  constructor(
    private readonly instances: InstanceRepository,
    private readonly sessions: PeerSessions,
    private readonly proofs: PeerProofs,
    private readonly proxy: PeerProxy,
    private readonly host: WorkDeliveryHost,
    private readonly delivery: WorkDeliveryService,
  ) {}

  pin(peerId: string): Promise<() => Promise<void>> {
    return this.proxy.pinHistoryOwner(peerId);
  }

  async requireCapability(
    peerId: string,
    assertCurrent: () => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await this.proxy.workDeliveryIdentity(peerId, assertCurrent, signal);
    await assertCurrent();
    if (response.status === 401 || response.status === 403)
      throw new ForbiddenException('The paired owner denied access.');
    const identity = WorkDeliveryEnvironmentSchema.safeParse(response.value);
    if (response.status !== 200 || !identity.success || identity.data.instanceId !== peerId)
      throw new ServiceUnavailableException('The paired owner identity could not be verified.');
    const capability = identity.data.workDelivery;
    if (!capability || capability.state === 'unsupported')
      throw new WorkPeerUnsupported('The paired owner does not support tracked work delivery.');
    if (
      capability.state !== 'ready' ||
      capability.version !== deliveryContract.version ||
      capability.sha256 !== deliveryContract.sha256 ||
      !capability.operations.includes('peer')
    )
      throw new ServiceUnavailableException('The paired owner has no verified delivery capability.');
  }

  async call(
    peerId: string,
    command: WorkDeliveryPeerCommand,
    assertCurrent: () => void | Promise<void>,
    signal?: AbortSignal,
  ) {
    const peer = await this.sessions.active(peerId);
    const bootId = await this.sessions.recipientBootId(peerId);
    await assertCurrent();
    const callId = randomUUID();
    const deadline = Date.now() + proofLifetime;
    const proof = await this.proofs.sign({
      aud: peerId,
      purpose: 'work-delivery',
      nonce: callId,
      pairId: peer.pairId,
      bootId,
      binding: binding(callId, deadline, command),
      relay: false,
    });
    await assertCurrent();
    const request = WorkDeliveryPeerRequestSchema.parse({ v: 2, callId, deadline, command, proof });
    const response = await this.proxy.workDelivery(peerId, request, assertCurrent, signal);
    if (response.status === 401 || response.status === 403)
      throw new ForbiddenException('The paired owner denied access.');
    if (response.status === 404 && command.op === 'target')
      throw new NotFoundException('The work chat is unavailable.');
    const parsed = WorkDeliveryPeerReplySchema.safeParse(response.value);
    if (
      response.status !== 200 ||
      !parsed.success ||
      parsed.data.callId !== callId ||
      parsed.data.owner !== peerId ||
      parsed.data.result.op !== command.op
    )
      throw new ServiceUnavailableException('The original work owner did not confirm the operation.');
    return parsed.data.result;
  }

  async receive(request: Request, body: WorkDeliveryPeerRequest): Promise<WorkDeliveryPeerReply> {
    const context = authenticatedRequest(request);
    if (context.identity.kind !== 'peer') throw new ForbiddenException('A reciprocal instance connection is required.');
    const { token } = context.identity;
    const peerSession = await this.sessions.authorize(token);
    const peer = await this.sessions.active(peerSession.peerId);
    if (peerSession.relay) throw new ForbiddenException('A relayed device cannot authorize host work.');
    const { callId, deadline, command, proof } = body;
    const verified = await this.proofs.verify(
      peer.identity,
      proof,
      'work-delivery',
      callId,
      binding(callId, deadline, command),
      this.sessions.bootId,
    );
    if (verified.relay !== false || verified.pairId !== peer.pairId)
      throw new ForbiddenException('The work proof does not match this pairing.');
    const assertCurrent = async () => {
      context.assertCurrent();
      const now = Date.now();
      if (now >= deadline || deadline > now + proofLifetime + 5000)
        throw new ForbiddenException('The work proof has expired.');
      const current = await this.sessions.authorize(token);
      context.assertCurrent();
      if (current.relay || current.pairId !== peer.pairId || current.revision !== peer.revision)
        throw new ForbiddenException('The work pairing changed.');
    };
    await assertCurrent();
    this.consumeProof(peerSession.peerId, callId, deadline);
    const base = { v: 2 as const, callId, owner: this.instances.instanceId };
    if (command.op === 'capability')
      return { ...base, result: { op: 'capability', capability: this.host.capability() } };

    this.host.assertAvailable();
    if (!(await this.host.ownsWorkTarget(command.threadRef)))
      throw new NotFoundException('The work chat is unavailable.');
    if (command.op === 'target') return { ...base, result: { op: 'target', threadRef: command.threadRef } };

    const actor = workHash(workJson(['pi-kit:work-peer-actor:v2', peerSession.peerId, command.actor]));
    const { requestId, threadRef } = command;
    const assertAccess: WorkGuard<ReceiverScope> = async (scope) => {
      await assertCurrent();
      if (
        scope.actor !== actor ||
        scope.requestId !== requestId ||
        !sameWorkTarget(scope.threadRef, threadRef) ||
        !(await this.host.ownsWorkTarget(threadRef))
      )
        throw new ForbiddenException('The work target changed.');
      return true as const;
    };
    if (command.op === 'status')
      return {
        ...base,
        result: {
          op: 'status',
          status: await this.delivery.statusForCaller({ actor, requestId, threadRef }, assertAccess),
        },
      };

    const input = SendChatMessageParamsSchema.parse({
      target: threadRef,
      requestId,
      text: command.text,
      delivery: command.delivery,
    });
    const admitted = await this.delivery.receiveAndQueue(
      {
        requestId,
        threadRef,
        text: input.text,
        options: { delivery: input.delivery },
        images: [],
        fileRefs: [],
        chips: [],
      },
      { actor, assertAccess, source: 'voice' },
    );
    if (admitted.kind === 'accepted')
      await this.delivery.dispatchAccepted({
        requestId,
        threadRef,
        text: input.text,
        options: { delivery: input.delivery },
        images: [],
        fileRefs: [],
        chips: [],
      });
    return { ...base, result: { op: 'send', delivery: await this.delivery.senderStatus(requestId, threadRef) } };
  }

  private consumeProof(peerId: string, callId: string, deadline: number): void {
    const now = Date.now();
    for (const [id, expiresAt] of this.usedProofs) if (expiresAt <= now) this.usedProofs.delete(id);
    const key = JSON.stringify([peerId, callId]);
    if (this.usedProofs.has(key)) throw new ForbiddenException('The work proof was already used.');
    if (this.usedProofs.size >= proofCapacity)
      throw new ServiceUnavailableException('The paired work proof capacity is exhausted.');
    this.usedProofs.set(key, deadline);
  }
}
