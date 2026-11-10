import { ConflictException, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  VoiceWorkProposalSchema,
  type VoiceWorkProposal,
  type VoiceWorkProposalDecisionReplySchema,
} from '@pi-kit/protocol';
import type { z } from 'zod';
import { sameWorkTarget } from '../agui/work-peer-delivery';
import { sameVoiceSession } from '../db/voice-conversation-records';
import type { VoiceRuntimeLease } from './voice-live.service';
import { VoiceWorkDelivery } from './voice-work-delivery';

const lifetimeMs = 60_000;
const maxSurfaces = 32;

interface ProposalSlot {
  lease: VoiceRuntimeLease;
  pending?: VoiceWorkProposal;
  approving?: boolean;
  uncertain?: boolean;
}

@Injectable()
export class VoiceWorkProposals {
  private readonly slots = new Map<string, ProposalSlot>();

  constructor(private readonly delivery: VoiceWorkDelivery) {}

  stage(lease: VoiceRuntimeLease, text: string): boolean {
    try {
      lease.assertCurrent();
      const id = lease.session.sessionId;
      let slot = this.slot(lease);
      if (slot?.approving || slot?.uncertain || this.read(lease)) return false;
      if (!slot && this.slots.size >= maxSurfaces) return false;
      const target = this.delivery.selectedProposalTarget(lease.session.voiceChatRef);
      if (!target) return false;
      const pending = VoiceWorkProposalSchema.parse({
        requestId: randomUUID(),
        text,
        target,
        expiresAt: new Date(Date.now() + lifetimeMs).toISOString(),
      });
      if (!slot) {
        slot = { lease };
        lease.onRevoke(() => this.slots.delete(id));
        this.slots.set(id, slot);
      }
      slot.pending = pending;
      return true;
    } catch {
      return false;
    }
  }

  read(lease: VoiceRuntimeLease): VoiceWorkProposal | null {
    lease.assertCurrent();
    const slot = this.slot(lease);
    const pending = slot?.pending;
    if (!pending) return null;
    const selected = this.delivery.selectedProposalTarget(lease.session.voiceChatRef);
    if (
      !selected ||
      !sameWorkTarget(selected.threadRef, pending.target.threadRef) ||
      Date.now() >= Date.parse(pending.expiresAt)
    ) {
      slot.pending = undefined;
      return null;
    }
    return pending;
  }

  async decide(
    lease: VoiceRuntimeLease,
    signal: AbortSignal,
    requestId: string,
    decision: 'approve' | 'decline',
  ): Promise<z.output<typeof VoiceWorkProposalDecisionReplySchema>> {
    signal.throwIfAborted();
    const pending = this.read(lease);
    const slot = this.slot(lease);
    if (!slot || !pending || pending.requestId !== requestId)
      throw new ConflictException('The original work proposal is no longer pending.');

    // Consume before opening the mutation path. An ambiguous outcome is status-only.
    slot.pending = undefined;
    if (decision === 'decline') return { decision: 'declined' };

    slot.approving = true;
    slot.uncertain = true;
    try {
      const reply = await this.delivery.send(
        lease,
        signal,
        {
          v: 1,
          callId: randomUUID(),
          op: 'sendChatMessage',
          params: { requestId, target: 'current', text: pending.text, delivery: 'followUp' },
        },
        pending.target.threadRef,
      );
      slot.uncertain = reply.ok ? reply.result.retry === 'blockedUnknown' : reply.error.recovery === 'checkDelivery';
      return { decision: 'approved', reply };
    } finally {
      slot.approving = false;
    }
  }

  private slot(lease: VoiceRuntimeLease): ProposalSlot | undefined {
    const slot = this.slots.get(lease.session.sessionId);
    if (slot && (slot.lease.surfaceId !== lease.surfaceId || !sameVoiceSession(slot.lease.session, lease.session)))
      throw new ConflictException('The voice proposal belongs to a different live session.');
    return slot;
  }
}
