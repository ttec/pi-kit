import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  WorkRetryBindingSchema,
  type DeliveryResult,
  type PreparedWorkIntent,
  type SessionRef,
  type WorkIntakeEnvelope,
  type WorkRetryBinding,
  type VoiceChatRef,
} from '@pi-kit/protocol';
import {
  WorkDeliveriesRepository,
  type WorkAdmissionResult,
  type WorkClaim,
  type WorkPendingRetryAuthority,
  type WorkReceiverAuthority,
  type WorkSender,
} from '../db/work-deliveries.repository';
import {
  WorkDeliveryRejected,
  parseWorkIntake,
  receiverScopeSchema,
  workJson,
  type ReceiverScope,
  type RetryScope,
  type VerifiedOriginal,
  type WorkGuard,
  type WorkRetryConsent,
} from '../db/work-deliveries.schema';
import type { PiQueueEditor, PiQueueIdentity, PiWorkInvocation } from '../pi/pi-session.service';

type WorkArtifact = PreparedWorkIntent['artifact'];
type WorkTarget = WorkIntakeEnvelope['threadRef'];
type WorkReplacementWake = () => void | Promise<void>;
export type WorkRetryLookup = (
  scope: Readonly<RetryScope>,
  signal: AbortSignal,
) => Promise<WorkPendingRetryAuthority | undefined>;

export interface WorkRuntimeRun {
  intake: WorkIntakeEnvelope;
  artifact?: WorkArtifact;
  signal: AbortSignal;
  assertTarget?(): void;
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
  private readonly preparing = new Map<string, Promise<void>>();
  private readonly closing = new Set<string>();
  private readonly queueClaims = new WeakMap<PiQueueIdentity, { claim: WorkClaim; signal: AbortSignal }>();
  private wakeReplacement?: WorkReplacementWake;

  constructor(
    private readonly repository: WorkDeliveriesRepository,
    private readonly runtime: WorkDeliveryRuntime,
    private readonly confirmations: WorkRetryIssuer,
  ) {}

  receiveAndQueue(input: WorkIntakeEnvelope, authority: WorkReceiverAuthority) {
    this.admit();
    return this.repository.receiveAndQueue(input, authority);
  }

  prepareSenderOnce(input: WorkIntakeEnvelope, sender: WorkSender, assertAccess: WorkGuard<ReceiverScope>) {
    this.admit();
    return this.repository.prepareSenderOnce(input, sender, assertAccess);
  }

  readOriginalSender(requestId: string, actor: string, assertAccess: WorkGuard<ReceiverScope>) {
    this.admit();
    return this.repository.readOriginalSender(requestId, actor, assertAccess);
  }

  readVoiceSender(
    source: VoiceChatRef,
    requestId: string,
    assertAccess: WorkGuard<ReceiverScope>,
    origin?: SessionRef,
  ) {
    this.admit();
    return this.repository.readVoiceSender(source, requestId, assertAccess, origin);
  }

  statusForCaller(scope: ReceiverScope, assertAccess: WorkGuard<ReceiverScope>, absence?: VerifiedOriginal) {
    this.admit();
    return this.repository.statusForCaller(scope, assertAccess, absence);
  }

  readRetryCandidate(
    scope: ReceiverScope,
    revision: number,
    assertAccess: WorkGuard<ReceiverScope>,
    absence?: VerifiedOriginal,
  ) {
    this.admit();
    return this.repository.readRetryCandidate(scope, revision, assertAccess, absence);
  }

  retireTarget(target: WorkTarget, assertRetirable: WorkGuard<WorkTarget>): void {
    this.admit();
    this.repository.retireTarget(target, assertRetirable);
  }

  /** The host attaches its observer and schedules first admissions separately, after the receipt commits. */
  setReplacementWake(wake: WorkReplacementWake): void {
    this.admit();
    if (this.wakeReplacement) throw new Error('Work delivery scheduler is already installed.');
    this.wakeReplacement = wake;
  }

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

  dispatchQueued(intake: WorkIntakeEnvelope): Promise<void> {
    this.admit();
    return this.drainItem(intake);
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
            .then(() => {
              if (this.stopping) return;
              if (this.wakeReplacement) return this.wakeReplacement();
              // Keep the existing standalone T19 dispatch until the host installs its ordered scheduler.
              return this.drainItem(intake);
            })
            .catch(() => this.logger.warn('Queue replacement dispatch stopped. Its receipt remains authoritative.'));
        }
      },
    };
  }

  private drainItem(intake: WorkIntakeEnvelope): Promise<void> {
    return this.own(intake.requestId, (signal, recordClaim) =>
      this.prepareExclusively(intake.requestId, signal, async (release) => {
        let current;
        try {
          current = this.repository.status(intake.requestId, intake.threadRef);
        } catch (error) {
          if (error instanceof WorkDeliveryRejected && error.code === 'TOMBSTONED') return;
          throw error;
        }
        if (!current.found || current.delivery.status !== 'queued') return;
        await this.runRegistered(intake, signal, recordClaim, release, () =>
          this.repository.claim(intake.requestId, current.delivery.deliveryRevision),
        );
      }),
    );
  }

  /** Notify at durable acceptance. The returned promise still settles the owned runtime handoff. */
  async retryConfirmed(
    input: RetryScope,
    assertAccess: WorkGuard<ReceiverScope>,
    lookup: WorkRetryLookup,
    onAccepted?: () => void | Promise<void>,
  ): Promise<WorkAdmissionResult> {
    this.admit();
    const { actor, requestId, threadRef } = input;
    const scope = {
      ...receiverScopeSchema.parse({ actor, requestId, threadRef }),
      binding: WorkRetryBindingSchema.parse(input.binding),
    };
    let result = this.repository.readConsumedRetry(scope, assertAccess);
    if (result) return { kind: 'observed', delivery: result };
    let accepted = false;
    await this.own(
      scope.requestId,
      async (signal, recordClaim) => {
        const found = await lookup(structuredClone(scope), signal);
        this.admit(signal);
        result = this.repository.readConsumedRetry(scope, assertAccess);
        if (result) return;
        if (!found) throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
        const { deadline, assertPendingProof } = found;
        const mode =
          found.mode.kind === 'received'
            ? { kind: 'received' as const }
            : {
                kind: 'absent' as const,
                original: {
                  intake: parseWorkIntake(found.mode.original.intake),
                  assertOriginal: found.mode.original.assertOriginal,
                },
              };
        const authority = { mode, deadline, assertPendingProof };
        const verified = this.repository.readPendingRetry(scope, assertAccess, authority);
        if (verified.kind === 'consumed') {
          result = verified.delivery;
          return;
        }
        await this.prepareExclusively(scope.requestId, signal, async (release) => {
          const current = this.repository.readPendingRetry(scope, assertAccess, authority);
          if (current.kind === 'consumed') {
            result = current.delivery;
            return;
          }
          await this.run(
            current.intake,
            current.artifact,
            signal,
            recordClaim,
            release,
            (stagedArtifact) => {
              result = this.repository.readConsumedRetry(scope, assertAccess);
              if (result) return;
              this.runtime.assertAvailable();
              const committed = this.repository.commitConfirmedRetry({
                scope,
                assertAccess,
                ...authority,
                stagedArtifact,
              });
              if (committed.kind === 'claimed') {
                accepted = true;
                return committed.claim;
              }
              result = committed.delivery;
              return undefined;
            },
            onAccepted,
          );
        });
      },
      `confirmed:${randomUUID()}`,
    );
    if (result) return { kind: 'observed', delivery: result };
    if (!accepted) throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
    this.admit();
    const status = this.repository.status(scope.requestId, scope.threadRef);
    if (!status.found) throw new WorkDeliveryRejected('NOT_FOUND');
    return { kind: 'accepted', delivery: status.delivery };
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
        await this.prepareExclusively(request.requestId, signal, async (release) => {
          if (intake && consent.mode === 'absent') this.repository.reserveAbsentRetry(intake, consent);
          else this.repository.storeConfirmation(consent.binding);
          if (this.repository.retryReplay(request)) return;
          await this.runRegistered(this.repository.intake(request.requestId), signal, recordClaim, release, () => {
            const claim = this.repository.retry(request);
            return claim.consumption === 'first' ? claim : undefined;
          });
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

  private async prepareExclusively(
    requestId: string,
    signal: AbortSignal,
    prepare: (release: () => void) => Promise<void>,
  ): Promise<void> {
    const predecessor = this.preparing.get(requestId);
    let unlock!: () => void;
    const turn = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    this.preparing.set(requestId, turn);
    const release = () => {
      if (this.preparing.get(requestId) === turn) this.preparing.delete(requestId);
      unlock();
    };
    try {
      await predecessor;
      this.admit(signal);
      await prepare(release);
    } finally {
      release();
    }
  }

  private runRegistered(
    intake: WorkIntakeEnvelope,
    signal: AbortSignal,
    recordClaim: (claim: WorkClaim) => void,
    release: () => void,
    takeClaim: () => WorkClaim | undefined,
  ): Promise<void> {
    return this.run(
      intake,
      this.repository.prepared(intake.requestId)?.artifact,
      signal,
      recordClaim,
      release,
      (artifact) => {
        this.runtime.assertAvailable();
        this.repository.bindPrepared(intake.requestId, artifact);
        return takeClaim();
      },
    );
  }

  private async run(
    intake: WorkIntakeEnvelope,
    artifact: WorkArtifact | undefined,
    signal: AbortSignal,
    recordClaim: (claim: WorkClaim) => void,
    release: () => void,
    takeClaim: (artifact: WorkArtifact) => WorkClaim | undefined,
    onAccepted?: () => void | Promise<void>,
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
        artifact,
        signal,
        claim: (artifact) => {
          assertOwned();
          if (claimed) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
          claimed = true;
          const claim = takeClaim(artifact);
          if (!claim) {
            release();
            return;
          }
          recordClaim(claim);
          const queueIdentity = Object.freeze({
            requestId: claim.requestId,
            queueEntryId: claim.queueEntryId,
            attemptId: claim.attemptId,
            threadRef: Object.freeze({ ...intake.threadRef }),
          });
          this.queueClaims.set(queueIdentity, { claim, signal });
          release();
          const invocation: PiWorkInvocation = {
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
          this.notifyAccepted(onAccepted);
          return invocation;
        },
      });
      this.admit(signal);
    } finally {
      running = false;
    }
  }

  private notifyAccepted(onAccepted?: () => void | Promise<void>): void {
    if (!onAccepted) return;
    const lost = () => this.logger.warn('Retry acceptance notification failed. Its receipt remains authoritative.');
    try {
      void Promise.resolve(onAccepted()).catch(lost);
    } catch {
      lost();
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
