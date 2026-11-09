import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  WorkRetryBindingSchema,
  type DeliveryResult,
  type PreparedWorkIntent,
  type WorkIntakeEnvelope,
  type WorkRetryBinding,
} from '@pi-kit/protocol';
import {
  WorkDeliveriesRepository,
  type WorkAppendProof,
  type WorkClaim,
  type WorkSender,
} from '../db/work-deliveries.repository';
import { WorkDeliveryRejected, parseWorkIntake, workJson, type WorkRetryConsent } from '../db/work-deliveries.schema';

export type WorkRuntimeResult =
  { kind: 'sdkAccepted' } | { kind: 'handled' } | { kind: 'visible'; proof: WorkAppendProof };

/** T18 owns the actual existing runner/SDK seam. No production append proof is synthesized here. */
export abstract class WorkDeliveryRuntime {
  /** Synchronous denial when no trusted runtime is installed; never a caller-supplied dispatch authorization. */
  abstract assertAvailable(): void;
  abstract prepare(intake: WorkIntakeEnvelope, signal: AbortSignal): Promise<PreparedWorkIntent['artifact']>;
  /** Runner readiness may await here; this method must not invoke the SDK or schedule an unowned invocation. */
  abstract ready(claim: WorkClaim, signal: AbortSignal): Promise<void>;
  /** Begins the real SDK call synchronously; all asynchronous work remains owned until this promise settles. */
  abstract invoke(claim: WorkClaim, signal: AbortSignal): Promise<WorkRuntimeResult>;
}

/** T20 supplies stored consent and, for absence, independently loaded original sender bytes. */
export abstract class WorkRetryIssuer {
  abstract lookup(callerId: string, confirmationId: string, signal: AbortSignal): Promise<WorkRetryConsent | undefined>;
}

export const unavailableWorkRuntime: WorkDeliveryRuntime = {
  assertAvailable: () => {
    throw new Error('The durable work runtime is not installed.');
  },
  prepare: () => Promise.reject(new Error('The durable work runtime is not installed.')),
  ready: () => Promise.reject(new Error('The durable work runtime is not installed.')),
  invoke: () => Promise.reject(new Error('The durable work runtime is not installed.')),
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
  private stopping = false;
  private readonly continuations = new Map<string, WorkContinuation>();
  private readonly closing = new Set<string>();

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
      await this.own(intake.requestId, async (signal, recordClaim) => {
        this.runtime.assertAvailable();
        const prepared = this.repository.prepared(intake.requestId);
        if (!prepared) {
          const artifact = await this.runtime.prepare(intake, signal);
          this.admit(signal);
          this.repository.bindPrepared(intake.requestId, artifact);
        }
        this.admit(signal);
        const current = this.repository.status(intake.requestId, intake.threadRef);
        if (!current.found || current.delivery.status !== 'queued') return;
        this.runtime.assertAvailable();
        const claim = this.repository.claim(intake.requestId, current.delivery.deliveryRevision);
        recordClaim(claim);
        await this.invoke(claim, signal);
      });
    }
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
        this.runtime.assertAvailable();
        if (!this.repository.prepared(request.requestId)) {
          const artifact = await this.runtime.prepare(this.repository.intake(request.requestId), signal);
          this.admit(signal);
          this.repository.bindPrepared(request.requestId, artifact);
        }
        this.runtime.assertAvailable();
        const claim = this.repository.retry(request);
        if (claim.consumption === 'first') {
          recordClaim(claim);
          await this.invoke(claim, signal);
        }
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
      for (const continuation of owned) continuation.abort.abort();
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
    for (const continuation of this.continuations.values()) continuation.abort.abort();
    await Promise.allSettled([...this.continuations.values()].map((continuation) => continuation.done));
  }

  private async invoke(claim: WorkClaim, signal: AbortSignal): Promise<void> {
    await this.runtime.ready(claim, signal);
    this.admit(signal);
    this.repository.enterSdk(claim);
    // There is deliberately no await between this durable recheck and the real runtime entry.
    const outcome = await this.runtime.invoke(claim, signal);
    // Claimed ambiguity is retained if teardown or storage failure prevents proof publication.
    this.admit();
    switch (outcome.kind) {
      case 'sdkAccepted':
        this.repository.sdkAccepted(claim);
        break;
      case 'handled':
        this.repository.handled(claim);
        break;
      case 'visible':
        this.repository.visible(claim, outcome.proof);
        break;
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
