import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  WorkRetryBindingSchema,
  type DeliveryResult,
  type PreparedWorkIntent,
  type WorkIntakeEnvelope,
  type WorkRetryBinding,
} from '@pi-kit/protocol';
import { WorkDeliveriesRepository, type WorkClaim, type WorkSender } from '../db/work-deliveries.repository';
import { WorkDeliveryRejected, parseWorkIntake, workJson, type WorkRetryConsent } from '../db/work-deliveries.schema';
import type { PiQueueEditor, PiQueueIdentity, PiWorkInvocation } from '../pi/pi-session.service';

type WorkArtifact = PreparedWorkIntent['artifact'];

export interface WorkRuntimeRun {
  intake: WorkIntakeEnvelope;
  artifact?: WorkArtifact;
  signal: AbortSignal;
  claim(artifact: WorkArtifact): PiWorkInvocation | undefined;
}

/** T18 owns the actual existing runner/SDK seam. No production append proof is synthesized here. */
export abstract class WorkDeliveryRuntime {
  /** Synchronous denial when no trusted runtime is installed; never a caller-supplied dispatch authorization. */
  abstract assertAvailable(): void;
  /** Owns the runner handoff until submission, handled input, or a stopped or failed preparation. */
  abstract run(request: WorkRuntimeRun): Promise<void>;
}

/** T20 supplies stored consent and, for absence, independently loaded original sender bytes. */
export abstract class WorkRetryIssuer {
  abstract lookup(callerId: string, confirmationId: string, signal: AbortSignal): Promise<WorkRetryConsent | undefined>;
}

export const unavailableWorkRuntime: WorkDeliveryRuntime = {
  assertAvailable: () => {
    throw new Error('The durable work runtime is not installed.');
  },
  run: () => Promise.reject(new Error('The durable work runtime is not installed.')),
};
export const unavailableWorkRetryIssuer: WorkRetryIssuer = { lookup: () => Promise.resolve(undefined) };

interface WorkContinuation {
  requestId: string;
  abort: AbortController;
  done: Promise<void>;
  claim?: WorkClaim;
}

/** Coordinates register work, never duplicates the runner's idle/busy, queue or transcript algorithms. */
@Injectable()
export class WorkDeliveryService implements OnModuleDestroy {
  private readonly logger = new Logger(WorkDeliveryService.name);
  private stopping = false;
  private readonly continuations = new Map<string, WorkContinuation>();
  private readonly closing = new Set<string>();
  private readonly queueClaims = new WeakMap<PiQueueIdentity, { claim: WorkClaim; signal: AbortSignal }>();

  constructor(
    private readonly repository: WorkDeliveriesRepository,
    private readonly runtime: WorkDeliveryRuntime,
    private readonly confirmations: WorkRetryIssuer,
  ) {}

  receive(input: unknown, sender?: WorkSender): DeliveryResult {
    this.admit();
    return this.repository.receive(input, sender);
  }

  prepareSender(input: unknown, sender: WorkSender): DeliveryResult {
    this.admit();
    return this.repository.prepareSender(input, sender);
  }

  queue(requestId: string, expectedRevision: number): DeliveryResult {
    this.admit();
    return this.repository.queue(requestId, expectedRevision);
  }

  status(requestId: string, originalTarget: WorkIntakeEnvelope['threadRef']) {
    this.admit();
    return this.repository.status(requestId, originalTarget);
  }

  /** Remote freshness remains T20's authenticated receiver lookup; this returns the retained original-owner observation. */
  senderStatus(requestId: string, originalTarget: WorkIntakeEnvelope['threadRef']): DeliveryResult {
    this.admit();
    return this.repository.senderStatus(requestId, originalTarget);
  }

  observeSender(observation: DeliveryResult): DeliveryResult {
    this.admit();
    return this.repository.observeSender(observation);
  }

  /** Recovery is explicit after the host has exclusively acquired this profile, before ordinary drain. */
  recover(): void {
    this.admit();
    if (this.continuations.size) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    this.repository.recover();
  }

  async drain(): Promise<void> {
    this.admit();
    // Preserve outbox order. The existing runtime determines idle/busy behavior under its thread gate.
    for (const intake of this.repository.queued()) {
      this.admit();
      await this.drainItem(intake);
    }
  }

  queueEditor(): PiQueueEditor {
    const claims = (identities: readonly PiQueueIdentity[]) => {
      this.admit();
      return identities.map((identity) => {
        const owned = this.queueClaims.get(identity);
        if (!owned) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
        this.admit(owned.signal);
        return owned.claim;
      });
    };
    return {
      assertAccepted: (identities) => this.repository.assertAcceptedQueue(claims(identities)),
      commit: (identities, replacement, exclude) => {
        const artifact = replacement && {
          text: replacement.text,
          images: replacement.images,
          options: { delivery: replacement.kind },
        };
        const intake = this.repository.editAcceptedQueue(claims(identities), artifact, exclude);
        if (intake) {
          void Promise.resolve()
            .then(() => this.drainItem(intake))
            .catch(() => this.logger.warn('Queue replacement dispatch stopped. Its receipt remains authoritative.'));
        }
      },
    };
  }

  private drainItem(intake: WorkIntakeEnvelope): Promise<void> {
    return this.own(intake.requestId, async (signal, recordClaim) => {
      const current = this.repository.status(intake.requestId, intake.threadRef);
      if (!current.found || current.delivery.status !== 'queued') return;
      await this.run(intake, signal, recordClaim, () =>
        this.repository.claim(intake.requestId, current.delivery.deliveryRevision),
      );
    });
  }

  async retry(callerId: string, input: WorkRetryBinding, absentIntake?: WorkIntakeEnvelope): Promise<DeliveryResult> {
    this.admit();
    const request = WorkRetryBindingSchema.parse(input);
    // Parse and clone before the first await or single-flight lookup; callers retain no mutable input alias.
    const intake = absentIntake === undefined ? undefined : parseWorkIntake(absentIntake);
    const retryInput = intake ? { mode: 'absent', intake } : { mode: 'received' };
    await this.own(
      request.requestId,
      async (signal, recordClaim) => {
        const consent = await this.confirmations.lookup(callerId, request.confirmationId, signal);
        this.admit(signal);
        if (
          !consent ||
          consent.mode !== (intake ? 'absent' : 'received') ||
          consent.binding.callerId !== callerId ||
          workJson(WorkRetryBindingSchema.parse(consent.binding)) !== workJson(request)
        )
          throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
        if (intake && consent.mode === 'absent') this.repository.reserveAbsentRetry(intake, consent);
        else this.repository.storeConfirmation(consent.binding);
        if (this.repository.retryReplay(request)) return;
        await this.run(this.repository.intake(request.requestId), signal, recordClaim, () => {
          const claim = this.repository.retry(request);
          return claim.consumption === 'first' ? claim : undefined;
        });
      },
      // Only exact inputs share consent lookup; unverified calls cannot reserve priority over other inputs.
      `retry:${workJson({ callerId, request, retryInput })}`,
    );
    this.admit();
    const status = this.repository.status(request.requestId, request.threadRef);
    if (!status.found) throw new WorkDeliveryRejected('NOT_FOUND');
    return status.delivery;
  }

  /** Revokes and joins only this service's owned continuation before committing proof of noninvocation. */
  async cancelBeforeSdk(requestId: string, originalTarget: WorkIntakeEnvelope['threadRef']): Promise<DeliveryResult> {
    this.admit();
    this.repository.status(requestId, originalTarget);
    if (this.closing.has(requestId)) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    this.closing.add(requestId);
    try {
      const owned = [...this.continuations.values()].filter((continuation) => continuation.requestId === requestId);
      for (const continuation of owned) continuation.abort.abort(new WorkDeliveryRejected('CONTINUATION_CANCELLED'));
      await Promise.allSettled(owned.map((continuation) => continuation.done));
      this.admit();
      const claims = owned.flatMap((continuation) => (continuation.claim ? [continuation.claim] : []));
      if (claims.length > 1) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      if (claims.length === 1) return this.repository.closeBeforeSdk(claims[0], 'CANCELLED_BEFORE_DELIVERY');
      const current = this.repository.status(requestId, originalTarget);
      if (!current.found) throw new WorkDeliveryRejected('NOT_FOUND');
      // A persisted claim without a live owned predecessor is deliberately not interpreted as closed.
      return this.repository.failBeforeClaim(requestId, current.delivery.deliveryRevision, 'CANCELLED_BEFORE_DELIVERY');
    } finally {
      this.closing.delete(requestId);
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    for (const continuation of this.continuations.values())
      continuation.abort.abort(new WorkDeliveryRejected('SHUTTING_DOWN'));
    await Promise.allSettled([...this.continuations.values()].map((continuation) => continuation.done));
  }

  private async run(
    intake: WorkIntakeEnvelope,
    signal: AbortSignal,
    recordClaim: (claim: WorkClaim) => void,
    takeClaim: () => WorkClaim | undefined,
  ): Promise<void> {
    this.admit(signal);
    this.runtime.assertAvailable();
    let running = true;
    let claimed = false;
    const assertOwned = () => {
      this.admit(signal);
      if (!running) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    };
    try {
      await this.runtime.run({
        intake,
        artifact: this.repository.prepared(intake.requestId)?.artifact,
        signal,
        claim: (artifact) => {
          assertOwned();
          if (claimed) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
          claimed = true;
          this.runtime.assertAvailable();
          this.repository.bindPrepared(intake.requestId, artifact);
          const claim = takeClaim();
          if (!claim) return;
          recordClaim(claim);
          const queueIdentity = Object.freeze({
            requestId: claim.requestId,
            queueEntryId: claim.queueEntryId,
            attemptId: claim.attemptId,
            threadRef: Object.freeze({ ...intake.threadRef }),
          });
          this.queueClaims.set(queueIdentity, { claim, signal });
          return {
            queueEntryId: claim.queueEntryId,
            queueIdentity,
            signal,
            enterSdk: () => {
              assertOwned();
              this.repository.enterSdk(claim);
            },
            assertSdkCurrent: () => {
              assertOwned();
              this.repository.assertInvoking(claim);
            },
            submitted: assertOwned,
            accepted: () => {
              assertOwned();
              this.repository.sdkAccepted(claim);
            },
            handled: () => {
              assertOwned();
              this.repository.handled(claim);
            },
            assertBoundOwner: (afterAppend) => {
              this.admit(signal);
              this.repository.assertBoundAttempt(claim, afterAppend);
            },
            appended: (entry) => {
              // A queued object's owning SDK session can append after the admission promise settles.
              this.admit(signal);
              if (entry.sessionId !== intake.threadRef.threadId) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
              this.repository.visible(claim, { ...entry, proofId: randomUUID() });
            },
          };
        },
      });
      this.admit(signal);
    } finally {
      running = false;
    }
  }

  private own(
    requestId: string,
    operation: (signal: AbortSignal, recordClaim: (claim: WorkClaim) => void) => Promise<void>,
    key = requestId,
  ): Promise<void> {
    if (this.closing.has(requestId)) throw new WorkDeliveryRejected('CONTINUATION_CANCELLED');
    const existing = this.continuations.get(key);
    if (existing) return existing.done;
    this.admit();
    const abort = new AbortController();
    const done = Promise.resolve().then(() => {
      this.admit(abort.signal);
      return operation(abort.signal, (claim) => {
        const owned = this.continuations.get(key);
        if (!owned || owned.done !== done) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
        owned.claim = claim;
      });
    });
    this.continuations.set(key, { requestId, abort, done });
    const clear = () => {
      if (this.continuations.get(key)?.done === done) this.continuations.delete(key);
    };
    void done.then(clear, clear);
    return done;
  }

  private admit(signal?: AbortSignal): void {
    if (this.stopping) throw new WorkDeliveryRejected('SHUTTING_DOWN');
    if (signal?.aborted) throw new WorkDeliveryRejected('CONTINUATION_CANCELLED');
  }
}
