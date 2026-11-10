import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { WorkRetryBindingSchema, type WorkRetryBinding } from '@pi-kit/protocol';
import {
  WorkDeliveryRejected,
  workHash,
  workJson,
  type ReceiverScope,
  type WorkGuard,
} from '../db/work-deliveries.schema';
import { WorkDeliveryService } from './work-delivery.service';

interface Confirmation {
  binding: WorkRetryBinding;
  deadline: number;
  intakeHash: string;
}

/** Short-lived workbench consent. The register, not this map, consumes it at the new SDK claim. */
@Injectable()
export class WorkDeliveryConfirmations {
  private readonly issued = new Map<string, Confirmation>();

  constructor(private readonly delivery: WorkDeliveryService) {}

  issue(scope: ReceiverScope, expectedDeliveryRevision: number, assertAccess: WorkGuard<ReceiverScope>) {
    const now = Date.now();
    for (const [id, proof] of this.issued) if (proof.deadline <= now) this.issued.delete(id);
    if (this.issued.size >= 1024) throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
    const candidate = this.delivery.readRetryCandidate(scope, expectedDeliveryRevision, assertAccess);
    if (candidate.kind !== 'received') throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
    const binding = WorkRetryBindingSchema.parse({
      confirmationId: randomUUID(),
      expectedDeliveryRevision,
      previousAttemptId: candidate.previousAttemptId,
      requestId: scope.requestId,
      threadRef: scope.threadRef,
      callerId: scope.actor,
    });
    const deadline = now + 30_000;
    this.issued.set(binding.confirmationId, {
      binding,
      deadline,
      intakeHash: workHash(workJson(candidate.intake)),
    });
    const { callerId: _caller, ...publicBinding } = binding;
    return { ...publicBinding, expiresAt: new Date(deadline).toISOString() };
  }

  async retry(binding: WorkRetryBinding, assertAccess: WorkGuard<ReceiverScope>) {
    const { callerId: actor, requestId, threadRef } = binding;
    const scope = { actor, requestId, threadRef, binding };
    return this.delivery.retryConfirmed(scope, assertAccess, async (candidate, signal) => {
      signal.throwIfAborted();
      const proof = this.issued.get(binding.confirmationId);
      if (!proof || Date.now() >= proof.deadline || workJson(candidate.binding) !== workJson(proof.binding))
        return undefined;
      return {
        deadline: proof.deadline,
        mode: { kind: 'received' },
        assertPendingProof: (current) => {
          if (
            this.issued.get(binding.confirmationId) !== proof ||
            Date.now() >= proof.deadline ||
            workJson(current.binding) !== workJson(proof.binding) ||
            workHash(workJson(current.originalIntake)) !== proof.intakeHash
          )
            throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
          return true;
        },
      };
    });
  }
}
