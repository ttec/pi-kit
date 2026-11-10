import { randomUUID } from 'node:crypto';
import { ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  SendChatMessageParamsSchema,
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
const binding = (callId: string, deadline: number, command: WorkDeliveryPeerCommand) =>
  PeerProofs.digest('pi-kit:work-delivery-peer:v1', callId, deadline, workJson(command));

export const sameWorkTarget = (a: ThreadRef, b: ThreadRef) =>
  a.instanceId === b.instanceId && a.threadId === b.threadId;

@Injectable()
export class WorkPeerDelivery {
  constructor(
    private readonly instances: InstanceRepository,
    private readonly sessions: PeerSessions,
    private readonly proofs: PeerProofs,
    private readonly proxy: PeerProxy,
    private readonly host: WorkDeliveryHost,
    private readonly delivery: WorkDeliveryService,
  ) {}

  pin(peerId: string): () => void {
    return this.proxy.pinHistoryOwner(peerId);
  }

  async call(peerId: string, command: WorkDeliveryPeerCommand, assertCurrent: () => void, signal?: AbortSignal) {
    const peer = this.sessions.active(peerId);
    const callId = randomUUID();
    const deadline = Date.now() + proofLifetime;
    const proof = await this.proofs.sign({
      aud: peerId,
      purpose: 'work-delivery',
      nonce: callId,
      pairId: peer.pairId,
      binding: binding(callId, deadline, command),
      relay: false,
    });
    assertCurrent();
    const request = WorkDeliveryPeerRequestSchema.parse({ v: 1, callId, deadline, command, proof });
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
    const peerSession = this.sessions.authorize(token);
    const peer = this.sessions.active(peerSession.peerId);
    if (peerSession.relay) throw new ForbiddenException('A relayed device cannot authorize host work.');
    const { callId, deadline, command, proof } = body;
    const verified = await this.proofs.verify(
      peer.identity,
      proof,
      'work-delivery',
      callId,
      binding(callId, deadline, command),
    );
    if (verified.relay !== false || verified.pairId !== peer.pairId)
      throw new ForbiddenException('The work proof does not match this pairing.');
    const assertCurrent = () => {
      context.assertCurrent();
      const now = Date.now();
      if (now >= deadline || deadline > now + proofLifetime + 5000)
        throw new ForbiddenException('The work proof has expired.');
      const current = this.sessions.authorize(token);
      if (current.relay || current.pairId !== peer.pairId || current.revision !== peer.revision)
        throw new ForbiddenException('The work pairing changed.');
    };
    assertCurrent();
    const base = { v: 1 as const, callId, owner: this.instances.instanceId };
    if (command.op === 'capability')
      return { ...base, result: { op: 'capability', capability: this.host.capability() } };

    this.host.assertAvailable();
    if (!this.host.ownsWorkTarget(command.threadRef)) throw new NotFoundException('The work chat is unavailable.');
    if (command.op === 'target') return { ...base, result: { op: 'target', threadRef: command.threadRef } };

    const actor = workHash(workJson(['pi-kit:work-peer-actor:v1', peerSession.peerId, command.actor]));
    const { requestId, threadRef } = command;
    const assertAccess: WorkGuard<ReceiverScope> = (scope) => {
      assertCurrent();
      if (
        scope.actor !== actor ||
        scope.requestId !== requestId ||
        !sameWorkTarget(scope.threadRef, threadRef) ||
        !this.host.ownsWorkTarget(threadRef)
      )
        throw new ForbiddenException('The work target changed.');
      return true;
    };
    if (command.op === 'status')
      return {
        ...base,
        result: { op: 'status', status: this.delivery.statusForCaller({ actor, requestId, threadRef }, assertAccess) },
      };

    const input = SendChatMessageParamsSchema.parse({
      target: threadRef,
      requestId,
      text: command.text,
      delivery: command.delivery,
    });
    const admitted = this.delivery.receiveAndQueue(
      {
        requestId,
        threadRef,
        text: input.text,
        options: { delivery: input.delivery },
        images: [],
        fileRefs: [],
        chips: [],
      },
      { actor, assertAccess },
    );
    if (admitted.kind === 'accepted') this.host.wake();
    return { ...base, result: { op: 'send', delivery: admitted.delivery } };
  }
}
