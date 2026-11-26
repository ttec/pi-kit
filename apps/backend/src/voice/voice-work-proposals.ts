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
import type { VoiceWorkLease } from './voice-live.service';
import { VoiceWorkDelivery } from './voice-work-delivery';

const lifetimeMs = 60_000;
const maxSurfaces = 32;

interface ProposalSlot {
  lease: VoiceWorkLease;
  pending?: VoiceWorkProposal;
  approving?: boolean;
  uncertain?: boolean;
}

@Injectable()
export class VoiceWorkProposals {
  private readonly slots = new Map<string, ProposalSlot>();

  constructor(private readonly delivery: VoiceWorkDelivery) {}

  async stage(lease: VoiceWorkLease, text: string): Promise<boolean> {
    try {
      await lease.assertCurrent();
      const id = lease.session.sessionId;
      let slot = this.slot(lease);
      if (slot?.approving || slot?.uncertain || (await this.read(lease))) return false;
      if (!slot && this.slots.size >= maxSurfaces) return false;
      const target = await this.delivery.selectedProposalTarget(lease.session.voiceChatRef);
      await lease.assertCurrent();
      slot = this.slot(lease);
      if (!target || slot?.pending || slot?.approving || slot?.uncertain) return false;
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

  async read(lease: VoiceWorkLease): Promise<VoiceWorkProposal | null> {
    await lease.assertCurrent();
    const slot = this.slot(lease);
    const pending = slot?.pending;
    if (!pending) return null;
    const selected = await this.delivery.selectedProposalTarget(lease.session.voiceChatRef);
    await lease.assertCurrent();
    if (slot?.pending !== pending) return null;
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
    lease: VoiceWorkLease,
    signal: AbortSignal,
    requestId: string,
    decision: 'approve' | 'decline',
  ): Promise<z.output<typeof VoiceWorkProposalDecisionReplySchema>> {
    signal.throwIfAborted();
    const pending = await this.read(lease);
    const slot = this.slot(lease);
    if (!slot || !pending || slot.pending !== pending || slot.approving || pending.requestId !== requestId)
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
          v: 2,
          callId: randomUUID(),
          op: 'sendChatMessage',
          params: { requestId, target: 'current', text: pending.text, delivery: 'followUp' },
        },
        pending.target.threadRef,
      );
      slot.uncertain = reply.ok ? reply.result.status === 'unknown' : reply.error.recovery === 'checkDelivery';
      return { decision: 'approved', reply };
    } finally {
      slot.approving = false;
    }
  }

  private slot(lease: VoiceWorkLease): ProposalSlot | undefined {
    const slot = this.slots.get(lease.session.sessionId);
    if (slot && (slot.lease.surfaceId !== lease.surfaceId || !sameVoiceSession(slot.lease.session, lease.session)))
      throw new ConflictException('The voice proposal belongs to a different live session.');
    return slot;
  }
}
