import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  GetDeliveryStatusReplySchema,
  SendChatMessageReplySchema,
  type DeliveryResult,
  type GetDeliveryStatusCallSchema,
  type GetDeliveryStatusResult,
  type SendChatMessageCallSchema,
  type ThreadRef,
  type VoiceContextFreeError,
  type VoiceChatRef,
  type VoiceWorkProposal,
  type WorkIntakeEnvelope,
} from '@pi-kit/protocol';
import type { z } from 'zod';
import { WorkDeliveryHost } from '../agui/work-delivery-host';
import { sameWorkTarget, WorkPeerDelivery, WorkPeerUnsupported } from '../agui/work-peer-delivery';
import { WorkDeliveryService } from '../agui/work-delivery.service';
import {
  type ReceiverScope,
  WorkDeliveryRejected,
  workHash,
  workJson,
  type WorkGuard,
} from '../db/work-deliveries.schema';
import { type WorkSender } from '../db/work-deliveries.repository';
import { VoiceSessionRepository, type VoicePluginAuthority } from '../db/voice-session.repository';
import { VoiceWriteRejected } from '../db/voice-session-write-guard';
import { VoiceWorkAssignmentsRepository } from '../db/voice-work-assignments.repository';
import type { VoiceWorkLease } from './voice-live.service';

type Send = z.output<typeof SendChatMessageCallSchema>;
type Status = z.output<typeof GetDeliveryStatusCallSchema>;
type GetDeliveryStatusReply = z.output<typeof GetDeliveryStatusReplySchema>;
type SendChatMessageReply = z.output<typeof SendChatMessageReplySchema>;
type ReceiptAccess = {
  sourceInstanceId: string;
  actor: string;
  signal: AbortSignal;
  assertCurrent(): void | Promise<void>;
};
type VoiceDeliveryAccess = ReceiptAccess & { authority: VoicePluginAuthority };

@Injectable()
export class VoiceWorkDelivery implements OnModuleDestroy {
  private readonly shutdown = new AbortController();
  private readonly outbound = new Set<Promise<unknown>>();

  constructor(
    private readonly host: WorkDeliveryHost,
    private readonly delivery: WorkDeliveryService,
    private readonly peers: WorkPeerDelivery,
    private readonly assignments: VoiceWorkAssignmentsRepository,
    private readonly sessions: VoiceSessionRepository,
  ) {}

  availabilityError(): VoiceContextFreeError | undefined {
    const capability = this.host.capability();
    if (capability.state === 'ready') return undefined;
    return {
      code: 'INSTANCE_UNAVAILABLE',
      message: 'Work delivery is currently unavailable for this data directory.',
      recovery: 'none',
    };
  }

  async selectedProposalTarget(source: VoiceChatRef): Promise<VoiceWorkProposal['target'] | undefined> {
    if (this.host.capability().state !== 'ready') return undefined;
    const selected = (await this.assignments.current(source))?.chat;
    if (!selected) return undefined;
    const { instanceId, threadId } = selected.chatRef;
    const threadRef = { instanceId, threadId };
    if (instanceId === source.instanceId) {
      if (!(await this.host.ownsWorkTarget(threadRef))) return undefined;
    } else {
      try {
        await (
          await this.peers.pin(instanceId)
        )();
      } catch {
        return undefined;
      }
    }
    return { threadRef, title: Array.from(selected.title).slice(0, 512).join('') };
  }

  async send(
    lease: VoiceWorkLease,
    signal: AbortSignal,
    call: Send,
    approvedTarget?: ThreadRef,
  ): Promise<SendChatMessageReply> {
    try {
      const unavailable = this.availabilityError();
      if (unavailable)
        return SendChatMessageReplySchema.parse({ v: 2, callId: call.callId, ok: false, error: unavailable });
      this.host.assertAvailable();
      const access = await this.authorize(lease, signal);
      const { requestId, target: selectedTarget, text, delivery } = call.params;
      const original = await this.delivery.readOriginalSender(
        requestId,
        access.actor,
        this.retainedGuard(access, requestId),
      );
      if (original) {
        if (
          (approvedTarget && !sameWorkTarget(approvedTarget, original.intake.threadRef)) ||
          workJson(original.original.selectedTarget) !== workJson(selectedTarget) ||
          original.intake.text !== text ||
          original.intake.options.delivery !== delivery
        )
          throw new ConflictException('Work request identity is already in use.');
        const status = await this.readStatus(access, requestId, original.intake.threadRef);
        if (!status.found) throw new ServiceUnavailableException('The original work receipt is unverified.');
        return SendChatMessageReplySchema.parse({ v: 2, callId: call.callId, ok: true, result: status.delivery });
      }

      const source = access.authority.session.voiceChatRef;
      const target =
        selectedTarget === 'current' ? (await this.assignments.current(source))?.chat.chatRef : selectedTarget;
      if (!target) throw new NotFoundException('Select a work chat first.');
      const threadRef = { instanceId: target.instanceId, threadId: target.threadId };
      if (approvedTarget && (selectedTarget !== 'current' || !sameWorkTarget(approvedTarget, threadRef)))
        throw new ForbiddenException('The approved work target changed.');
      const assertSelected = async () => {
        if (selectedTarget === 'current') {
          const current = (await this.assignments.current(source))?.chat.chatRef;
          if (!current || !sameWorkTarget(threadRef, current))
            throw new ForbiddenException('The current work target changed.');
        }
      };
      const sender: WorkSender = { original: { callerId: access.actor, selectedTarget }, authority: access.authority };
      const intake = { requestId, threadRef, text, options: { delivery }, images: [], fileRefs: [], chips: [] };
      let result: DeliveryResult;
      if (threadRef.instanceId === source.instanceId) {
        const admitted = await this.delivery.receiveAndQueue(intake, {
          actor: access.actor,
          sender,
          assertAccess: this.targetGuard(access, requestId, threadRef, assertSelected),
        });
        if (admitted.kind === 'accepted') await this.delivery.dispatchAccepted(intake);
        result = await this.delivery.senderStatus(requestId, threadRef);
      } else {
        result = await this.sendRemote(access, sender, intake, assertSelected);
      }
      return SendChatMessageReplySchema.parse({ v: 2, callId: call.callId, ok: true, result });
    } catch (error) {
      const { code, message } = this.failure(error);
      return this.sendFailure(call, code, message);
    }
  }

  async status(lease: VoiceWorkLease, signal: AbortSignal, call: Status): Promise<GetDeliveryStatusReply> {
    try {
      this.host.assertAvailable();
      const access = await this.authorize(lease, signal);
      const { requestId, threadRef } = call.params;
      const original = await this.delivery.readOriginalSender(
        requestId,
        access.actor,
        this.retainedGuard(access, requestId),
      );
      if (!original || !sameWorkTarget(original.intake.threadRef, threadRef))
        throw new ServiceUnavailableException('The original work receipt is unverified.');
      const result = await this.readStatus(access, requestId, threadRef);
      return GetDeliveryStatusReplySchema.parse({ v: 2, callId: call.callId, ok: true, result });
    } catch (error) {
      return GetDeliveryStatusReplySchema.parse({ v: 2, callId: call.callId, ok: false, error: this.failure(error) });
    }
  }

  async savedStatus(
    source: VoiceChatRef,
    signal: AbortSignal,
    assertOwner: () => void | Promise<void>,
    call: Status,
  ): Promise<GetDeliveryStatusReply> {
    try {
      const { requestId, threadRef } = call.params;
      const assertCurrent = async () => {
        signal.throwIfAborted();
        this.shutdown.signal.throwIfAborted();
        await assertOwner();
      };
      await assertCurrent();
      this.host.assertAvailable();
      const actor = await this.delivery.readVoiceSender(source, requestId, async (scope) => {
        await assertCurrent();
        if (scope.requestId !== requestId || !sameWorkTarget(scope.threadRef, threadRef))
          throw new ForbiddenException();
        return true as const;
      });
      if (!actor) throw new ServiceUnavailableException('The original work receipt is unverified.');
      const result = await this.readStatus(
        { sourceInstanceId: source.instanceId, actor, signal, assertCurrent },
        requestId,
        threadRef,
      );
      return GetDeliveryStatusReplySchema.parse({ v: 2, callId: call.callId, ok: true, result });
    } catch (error) {
      return GetDeliveryStatusReplySchema.parse({ v: 2, callId: call.callId, ok: false, error: this.failure(error) });
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled([...this.outbound]);
  }

  private async authorize(lease: VoiceWorkLease, signal: AbortSignal): Promise<VoiceDeliveryAccess> {
    const assertCurrent = async () => {
      signal.throwIfAborted();
      this.shutdown.signal.throwIfAborted();
      await lease.assertCurrent();
    };
    await assertCurrent();
    const authority = await this.sessions.binding(lease.session);
    if (authority.surfaceId !== lease.surfaceId) throw new VoiceWriteRejected('stale');
    const actor = workHash(workJson(['pi-kit:voice-work-actor:v1', lease.principalId, authority]));
    return { authority, sourceInstanceId: authority.session.voiceChatRef.instanceId, actor, signal, assertCurrent };
  }

  private async assertLocalTarget(target: ThreadRef): Promise<void> {
    if (!(await this.host.ownsWorkTarget(target))) throw new NotFoundException('The work chat is unavailable.');
  }

  private retainedGuard(access: ReceiptAccess, requestId: string): WorkGuard<ReceiverScope> {
    return async (scope) => {
      await access.assertCurrent();
      if (scope.actor !== access.actor || scope.requestId !== requestId) throw new ForbiddenException();
      if (scope.threadRef.instanceId === access.sourceInstanceId) await this.assertLocalTarget(scope.threadRef);
      return true as const;
    };
  }

  private targetGuard(
    access: ReceiptAccess,
    requestId: string,
    threadRef: ThreadRef,
    extra?: () => void | Promise<void>,
  ): WorkGuard<ReceiverScope> {
    const retained = this.retainedGuard(access, requestId);
    return async (scope) => {
      await retained(scope);
      await extra?.();
      if (!sameWorkTarget(threadRef, scope.threadRef)) throw new ForbiddenException();
      await access.assertCurrent();
      return true as const;
    };
  }

  private async sendRemote(
    access: VoiceDeliveryAccess,
    sender: WorkSender,
    intake: WorkIntakeEnvelope,
    assertSelected: () => void,
  ): Promise<DeliveryResult> {
    const {
      requestId,
      threadRef,
      text,
      options: { delivery },
    } = intake;
    const owner = threadRef.instanceId;
    const pinned = await this.peers.pin(owner);
    const preflight = async () => {
      await access.assertCurrent();
      await assertSelected();
      await pinned();
    };
    const signal = AbortSignal.any([access.signal, this.shutdown.signal, AbortSignal.timeout(6000)]);
    await this.peers.requireCapability(owner, preflight, signal);
    const target = await this.peers.call(owner, { op: 'target', threadRef }, preflight, signal);
    if (target.op !== 'target' || !sameWorkTarget(target.threadRef, threadRef)) throw new ForbiddenException();
    await preflight();
    this.host.assertAvailable();
    const accepted = await this.delivery.prepareSenderOnce(
      intake,
      sender,
      this.targetGuard(access, requestId, threadRef, preflight),
    );
    if (accepted.kind === 'observed') {
      const status = await this.readStatus(access, requestId, threadRef);
      return status.found ? status.delivery : accepted.delivery;
    }

    // Durable acceptance transfers the outbound work to this host, independently of the voice or HTTP lifetime.
    const dispatch = this.dispatchRemote(owner, { requestId, threadRef, text, delivery, actor: access.actor }, pinned);
    this.outbound.add(dispatch);
    try {
      return (await dispatch) ?? accepted.delivery;
    } finally {
      this.outbound.delete(dispatch);
    }
  }

  private async dispatchRemote(
    owner: string,
    command: { requestId: string; threadRef: ThreadRef; text: string; delivery: 'steer' | 'followUp'; actor: string },
    pinned: () => void | Promise<void>,
  ): Promise<DeliveryResult | undefined> {
    try {
      const current = async () => {
        this.shutdown.signal.throwIfAborted();
        await pinned();
      };
      const result = await this.peers.call(
        owner,
        { op: 'send', ...command },
        current,
        AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(6000)]),
      );
      if (
        result.op !== 'send' ||
        result.delivery.requestId !== command.requestId ||
        !sameWorkTarget(result.delivery.threadRef, command.threadRef)
      )
        return undefined;
      await current();
      return this.delivery.observeSender(result.delivery);
    } catch {
      return undefined;
    }
  }

  private async readStatus(
    access: ReceiptAccess,
    requestId: string,
    threadRef: ThreadRef,
  ): Promise<GetDeliveryStatusResult> {
    if (threadRef.instanceId === access.sourceInstanceId) {
      return this.delivery.statusForCaller(
        { actor: access.actor, requestId, threadRef },
        this.targetGuard(access, requestId, threadRef),
      );
    }
    const pinned = await this.peers.pin(threadRef.instanceId);
    const current = async () => {
      await access.assertCurrent();
      await pinned();
    };
    const signal = AbortSignal.any([access.signal, this.shutdown.signal, AbortSignal.timeout(6000)]);
    try {
      await this.peers.requireCapability(threadRef.instanceId, current, signal);
    } catch (error) {
      if (error instanceof WorkPeerUnsupported)
        throw new ServiceUnavailableException('The original work receipt is unverified.');
      throw error;
    }
    const reply = await this.peers.call(
      threadRef.instanceId,
      { op: 'status', requestId, threadRef, actor: access.actor },
      current,
      signal,
    );
    await current();
    if (
      reply.op !== 'status' ||
      !reply.status.found ||
      reply.status.delivery.requestId !== requestId ||
      !sameWorkTarget(reply.status.delivery.threadRef, threadRef)
    )
      throw new ServiceUnavailableException('The original work receipt is unverified.');
    return { found: true, delivery: await this.delivery.observeSender(reply.status.delivery) };
  }

  private sendFailure(call: Send, code: VoiceContextFreeError['code'], message: string): SendChatMessageReply {
    return SendChatMessageReplySchema.parse({
      v: 2,
      callId: call.callId,
      ok: false,
      error: { code, message, recovery: 'none' },
    });
  }

  private failure(error: unknown): VoiceContextFreeError {
    if (error instanceof VoiceWriteRejected)
      return { code: 'SESSION_STALE', message: 'The voice session changed.', recovery: 'refreshSession' };
    if (error instanceof WorkPeerUnsupported)
      return {
        code: 'UNSUPPORTED_OPTION',
        message: 'The paired owner does not support tracked work delivery.',
        recovery: 'none',
      };
    if (error instanceof ForbiddenException)
      return { code: 'ACCESS_DENIED', message: 'The work action is not authorized.', recovery: 'none' };
    if (error instanceof NotFoundException)
      return { code: 'NOT_FOUND', message: 'Select an accessible work chat.', recovery: 'none' };
    if (error instanceof ConflictException || (error instanceof WorkDeliveryRejected && error.code === 'ID_CONFLICT'))
      return {
        code: 'ID_CONFLICT',
        message: 'This work request already has a different binding.',
        recovery: 'checkDelivery',
      };
    return {
      code: 'INSTANCE_UNAVAILABLE',
      message: 'The original work outcome could not be confirmed.',
      recovery: 'checkDelivery',
    };
  }
}
