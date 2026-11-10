import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  DeliveryResultSchema,
  VoiceThreadRefSchema,
  WorkDeliveryRecordSchema,
  WorkRetryBindingSchema,
  WorkRequestIdSchema,
  type DeliveryResult,
  type GetDeliveryStatusResult,
  type PreparedWorkIntent,
  type SessionRef,
  type VoiceChatRef,
  type WorkDeliveryRecord,
  type WorkIntakeEnvelope,
  type WorkRetryBinding,
} from '@pi-kit/protocol';
import { DatabaseService } from './database.service';
import { sameVoiceSession } from './voice-conversation-records';
import { VoiceHistoryRepository } from './voice-history.repository';
import type { VoicePluginAuthority } from './voice-session.repository';
import { WorkDeliveryContinuityService } from './work-delivery-continuity.service';
import {
  assertWorkGuard,
  parseWorkIntake,
  prepareWorkIntent,
  receiverScopeSchema,
  WorkDeliveryRejected,
  workHash,
  workJson,
  workOriginalSchema,
  workSenderSchema,
  type PendingProofScope,
  type ReceiverScope,
  type RetryScope,
  type VerifiedOriginal,
  type WorkGuard,
  type WorkOriginal,
  type WorkRetryConsent,
} from './work-deliveries.schema';
import { advanceWorkObservation, projectWorkDelivery, recoverWorkDelivery } from './work-delivery';

type VoiceThreadRef = WorkIntakeEnvelope['threadRef'];

interface DeliveryRow {
  request_id: string;
  owner_instance_id: string;
  thread_id: string;
  intake_json: string;
  intake_hash: string;
  prepared_json: string | null;
  record_json: string;
  delivery_revision: number;
  queue_entry_id: string | null;
  retry_confirmation_id: string | null;
  tombstone: number;
  actor: string | null;
}
interface AttemptRow {
  attempt_id: string;
  request_id: string;
  claim_id: string;
  artifact_hash: string;
  state: 'claimed' | 'invoking' | 'sdkAccepted' | 'handled' | 'visible' | 'closed' | 'unknown';
  fence_id: string | null;
}
interface SenderRow {
  original_json: string;
  intake_json: string;
  observation_json: string | null;
  voice_chat_ref_json: string | null;
  handoff_revision: number;
}
export interface WorkClaim {
  requestId: string;
  attemptId: string;
  claimId: string;
  queueEntryId: string;
  prepared: PreparedWorkIntent;
}
export interface WorkSender {
  original: WorkOriginal;
  authority: VoicePluginAuthority;
}
export interface WorkReceiverAuthority {
  actor: string;
  sender?: WorkSender;
  assertAccess: WorkGuard<ReceiverScope>;
}
export interface WorkAdmissionResult {
  kind: 'accepted' | 'observed';
  delivery: DeliveryResult;
}
export type WorkRetryCandidate =
  | { kind: 'received'; previousAttemptId: string | null; intake: WorkIntakeEnvelope }
  | { kind: 'absent' }
  | { kind: 'blocked' };
export interface WorkPendingRetryAuthority {
  assertPendingProof: WorkGuard<PendingProofScope>;
  deadline: number;
  mode: { kind: 'received' } | { kind: 'absent'; original: VerifiedOriginal };
}
export interface ConfirmedRetryCommit extends WorkPendingRetryAuthority {
  scope: RetryScope;
  assertAccess: WorkGuard<ReceiverScope>;
  stagedArtifact: PreparedWorkIntent['artifact'];
}
export interface WorkAppendProof {
  proofId: string;
  messageId: string;
  visibleAt: string;
  sessionId?: string;
  sessionFile?: string;
  messageDigest?: string;
}

/** Sole durable register owner; all operational and presentation writes share the receipt connection. */
@Injectable()
export class WorkDeliveriesRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly history: VoiceHistoryRepository,
    private readonly continuity: WorkDeliveryContinuityService,
  ) {}

  assertAvailable(): void {
    this.transaction(() => undefined);
  }

  /** Negative guard for the old prompt route. It grants no receipt or replay authority. */
  knowsRequest(requestId: string): boolean {
    return this.find(requestId) !== undefined || this.sender(requestId) !== undefined;
  }

  receiveAndQueue(input: WorkIntakeEnvelope, authority: WorkReceiverAuthority): WorkAdmissionResult {
    const intake = parseWorkIntake(input);
    const scope = this.scopeFor(intake, authority.actor);
    const { assertAccess } = authority;
    const sender = authority.sender && this.parseSender(intake, authority.sender);
    const assertAccessNow = () => assertWorkGuard(assertAccess, scope);
    return this.transaction(
      (changed) => {
        const prior = this.scopedReceiver(scope, assertAccess);
        if (sender && sender.original.callerId !== scope.actor) this.unavailable();
        if (prior) {
          this.compare(prior, intake);
          if (sender) this.compareSender(intake, sender);
          return { kind: 'observed', delivery: projectWorkDelivery(this.record(prior)) };
        }
        const received = this.insertReceiver(intake, scope.actor);
        if (sender) this.insertSender(intake, sender, projectWorkDelivery(this.record(received)), true);
        const delivery = this.enqueue(received, 0);
        changed();
        return { kind: 'accepted', delivery };
      },
      () => {
        assertAccessNow();
        // On the idempotent handoff branch this rechecks T12 without a second write.
        if (sender) this.appendHandoff(intake, sender, 'unknown');
      },
    );
  }

  prepareSenderOnce(
    input: WorkIntakeEnvelope,
    inputSender: WorkSender,
    assertAccess: WorkGuard<ReceiverScope>,
  ): WorkAdmissionResult {
    const intake = parseWorkIntake(input);
    const sender = this.parseSender(intake, inputSender);
    const scope = this.scopeFor(intake, sender.original.callerId);
    const assertAccessNow = () => assertWorkGuard(assertAccess, scope);
    return this.transaction(
      (changed) => {
        assertAccessNow();
        if (scope.threadRef.instanceId === this.owner() || this.retired(scope.threadRef)) this.unavailable();
        const prior = this.sender(scope.requestId);
        if (prior) {
          const retained = this.retainedSender(scope.requestId, scope.actor, prior);
          if (workJson(retained.intake.threadRef) !== workJson(scope.threadRef)) this.unavailable();
          this.compareSender(intake, sender);
          return { kind: 'observed', delivery: this.senderProjection(scope.requestId, prior) };
        }
        if (this.find(scope.requestId)) this.unavailable();
        const delivery = this.unconfirmedSender(intake);
        this.insertSender(intake, sender, delivery);
        changed();
        return { kind: 'accepted', delivery };
      },
      () => {
        assertAccessNow();
        this.appendHandoff(intake, sender, 'unknown');
      },
    );
  }

  readOriginalSender(requestId: string, callerId: string, assertAccess: WorkGuard<ReceiverScope>) {
    WorkRequestIdSchema.parse(requestId);
    workOriginalSchema.shape.callerId.parse(callerId);
    return this.transaction(() => {
      const sender = this.sender(requestId);
      if (!sender) {
        if (this.find(requestId)) this.unavailable();
        return undefined;
      }
      const retained = this.retainedSender(requestId, callerId, sender);
      assertWorkGuard(assertAccess, this.scopeFor(retained.intake, callerId));
      return retained;
    });
  }

  readVoiceSender(
    source: VoiceChatRef,
    requestId: string,
    assertAccess: WorkGuard<ReceiverScope>,
    origin?: SessionRef,
  ) {
    WorkRequestIdSchema.parse(requestId);
    return this.transaction(() => {
      const row = this.sender(requestId);
      if (!row || row.voice_chat_ref_json !== workJson(source) || !this.history.hasHandoff(source, requestId))
        return undefined;
      const stored = workSenderSchema.parse(JSON.parse(row.original_json));
      const actor = stored.original.callerId;
      const retained = this.retainedSender(requestId, actor, row);
      if (origin && !sameVoiceSession(retained.authority.session, origin)) return undefined;
      assertWorkGuard(assertAccess, this.scopeFor(retained.intake, actor));
      return actor;
    });
  }

  statusForCaller(
    input: ReceiverScope,
    assertAccess: WorkGuard<ReceiverScope>,
    absence?: VerifiedOriginal,
  ): GetDeliveryStatusResult {
    const scope = receiverScopeSchema.parse(this.receiverScope(input));
    return this.transaction(() => {
      const row = this.scopedReceiver(scope, assertAccess);
      if (row) return { found: true as const, delivery: projectWorkDelivery(this.record(row)) };
      this.verifyOriginal(scope, absence);
      return { found: false as const, requestId: scope.requestId, threadRef: scope.threadRef };
    });
  }

  readRetryCandidate(
    input: ReceiverScope,
    expectedRevision: number,
    assertAccess: WorkGuard<ReceiverScope>,
    absence?: VerifiedOriginal,
  ): WorkRetryCandidate {
    const scope = receiverScopeSchema.parse(this.receiverScope(input));
    return this.transaction(() => {
      const row = this.scopedReceiver(scope, assertAccess);
      if (!row) {
        this.verifyOriginal(scope, absence);
        return { kind: expectedRevision === 0 ? 'absent' : 'blocked' };
      }
      return this.retryCandidate(row, expectedRevision);
    });
  }

  readConsumedRetry(input: RetryScope, assertAccess: WorkGuard<ReceiverScope>): DeliveryResult | undefined {
    const scope = this.retryScope(input);
    return this.transaction(() => this.consumedRetry(scope, this.scopedReceiver(scope, assertAccess)));
  }

  readPendingRetry(input: RetryScope, assertAccess: WorkGuard<ReceiverScope>, authority: WorkPendingRetryAuthority) {
    const scope = this.retryScope(input);
    return this.transaction(() => {
      const row = this.scopedReceiver(scope, assertAccess);
      const consumed = this.consumedRetry(scope, row);
      if (consumed) return { kind: 'consumed' as const, delivery: consumed };
      const candidate = this.pendingCandidate(scope, row, authority.mode);
      this.assertPending(scope, candidate.intake, authority);
      return { kind: 'pending' as const, ...candidate };
    });
  }

  commitConfirmedRetry(
    input: ConfirmedRetryCommit,
  ): { kind: 'claimed'; claim: WorkClaim } | { kind: 'consumed'; delivery: DeliveryResult } {
    const scope = this.retryScope(input.scope);
    const { assertAccess, assertPendingProof, deadline, stagedArtifact, mode } = input;
    const authority = { assertPendingProof, deadline, mode };
    let originalIntake: WorkIntakeEnvelope;
    return this.transaction(
      (changed) => {
        let row = this.scopedReceiver(scope, assertAccess);
        const consumed = this.consumedRetry(scope, row);
        if (consumed) return { kind: 'consumed', delivery: consumed };
        const binding = scope.binding;
        originalIntake = this.pendingCandidate(scope, row, mode).intake;
        this.assertPending(scope, originalIntake, authority);
        const originalCanonical = mode.kind === 'absent' ? workJson(originalIntake) : null;
        // A preexisting unconsumed confirmation cannot become authority for this path.
        if (!this.persistConfirmation(binding, originalCanonical)) throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
        row ??= this.insertReceiver(originalIntake, scope.actor, binding.confirmationId);
        const { prepared } = this.bindArtifact(row, stagedArtifact);
        const claim = this.newClaim({ ...row, prepared_json: workJson(prepared) });
        this.consumeConfirmation(binding, claim);
        changed();
        return { kind: 'claimed', claim };
      },
      () => {
        assertWorkGuard(assertAccess, this.receiverScope(scope));
        this.assertPending(scope, originalIntake, authority);
      },
    );
  }

  retireTarget(input: VoiceThreadRef, assertRetirable: WorkGuard<VoiceThreadRef>): void {
    const target = VoiceThreadRefSchema.parse(input);
    const assertRetirableNow = () => assertWorkGuard(assertRetirable, target);
    this.transaction((changed) => {
      if (target.instanceId !== this.owner()) this.unavailable();
      assertRetirableNow();
      if (this.retired(target)) return;
      this.database.db
        .prepare('INSERT INTO work_delivery_retired_targets VALUES (?, ?)')
        .run(target.instanceId, target.threadId);
      const rows = this.database.db
        .prepare(
          'SELECT request_id FROM work_deliveries WHERE owner_instance_id = ? AND thread_id = ? AND tombstone = 0',
        )
        .all(target.instanceId, target.threadId) as { request_id: string }[];
      for (const row of rows) this.scrub(row.request_id);
      changed();
    }, assertRetirableNow);
  }

  receive(input: unknown, sender?: WorkSender): DeliveryResult {
    const intake = parseWorkIntake(input);
    return this.transaction((changed) => {
      if (this.retired(intake.threadRef)) throw new WorkDeliveryRejected('TOMBSTONED');
      const prior = this.find(intake.requestId);
      if (prior) {
        this.compare(prior, intake);
        if (sender) this.compareSender(intake, sender);
        return projectWorkDelivery(this.record(prior));
      }
      if (this.sender(intake.requestId)) throw new WorkDeliveryRejected('ID_CONFLICT');
      if (intake.threadRef.instanceId !== this.owner()) throw new WorkDeliveryRejected('ID_CONFLICT');
      const delivery = projectWorkDelivery(this.record(this.insertReceiver(intake, null)));
      if (sender) this.insertSender(intake, sender, delivery, true);
      changed();
      return delivery;
    });
  }

  /** Remote sender commits before transport; this creates no receiver receipt or queue evidence. */
  prepareSender(input: unknown, sender: WorkSender): DeliveryResult {
    const intake = parseWorkIntake(input);
    return this.transaction((changed) => {
      const previous = this.sender(intake.requestId);
      if (previous) {
        this.compareSender(intake, sender);
        return this.senderProjection(intake.requestId, previous);
      }
      if (
        this.find(intake.requestId) ||
        intake.threadRef.instanceId === this.continuity.assert(this.database.db).ownerInstanceId
      )
        throw new WorkDeliveryRejected('ID_CONFLICT');
      const delivery = this.unconfirmedSender(intake);
      this.insertSender(intake, sender, delivery);
      changed();
      return delivery;
    });
  }

  /** T20 supplies an authenticated observation from the original receiver, never a transport guess. */
  observeSender(input: DeliveryResult): DeliveryResult {
    const next = DeliveryResultSchema.parse(input);
    return this.transaction((changed) => {
      const sender = this.sender(next.requestId);
      if (!sender) throw new WorkDeliveryRejected('NOT_FOUND');
      if (sender.observation_json === null) throw new WorkDeliveryRejected('ID_CONFLICT');
      const previous = DeliveryResultSchema.parse(JSON.parse(sender.observation_json));
      if (workJson(previous) === workJson(next)) return previous;
      advanceWorkObservation(previous, next);
      this.updateSender(next);
      changed();
      return next;
    });
  }

  status(requestId: string, target: VoiceThreadRef) {
    WorkRequestIdSchema.parse(requestId);
    const ref = VoiceThreadRefSchema.parse(target);
    return this.transaction(() => {
      if (ref.instanceId !== this.continuity.assert(this.database.db).ownerInstanceId)
        throw new WorkDeliveryRejected('ID_CONFLICT');
      if (this.retired(ref)) throw new WorkDeliveryRejected('TOMBSTONED');
      const row = this.find(requestId);
      if (!row) return { found: false as const, requestId, threadRef: ref };
      this.assertTarget(row, ref);
      return { found: true as const, delivery: projectWorkDelivery(this.record(row)) };
    });
  }

  senderStatus(requestId: string, target: VoiceThreadRef): DeliveryResult {
    WorkRequestIdSchema.parse(requestId);
    const ref = VoiceThreadRefSchema.parse(target);
    return this.transaction(() => {
      const sender = this.sender(requestId);
      if (!sender) throw new WorkDeliveryRejected('NOT_FOUND');
      if (sender.observation_json === null) {
        const row = this.require(requestId);
        this.assertTarget(row, ref);
        return projectWorkDelivery(this.record(row));
      }
      const intake = parseWorkIntake(JSON.parse(sender.intake_json));
      if (workJson(intake.threadRef) !== workJson(ref)) throw new WorkDeliveryRejected('ID_CONFLICT');
      return this.senderProjection(requestId, sender);
    });
  }

  queue(requestId: string, expectedRevision: number): DeliveryResult {
    return this.transaction((changed) => {
      const delivery = this.enqueue(this.require(requestId), expectedRevision);
      changed();
      return delivery;
    });
  }

  queued(): WorkIntakeEnvelope[] {
    return this.transaction(() =>
      (
        this.database.db
          .prepare(
            "SELECT * FROM work_deliveries WHERE tombstone = 0 AND json_extract(record_json, '$.state') = 'queued' ORDER BY outbox_order",
          )
          .all() as DeliveryRow[]
      ).map((row) => parseWorkIntake(JSON.parse(row.intake_json))),
    );
  }

  bindPrepared(requestId: string, artifact: unknown): PreparedWorkIntent {
    return this.transaction((changed) => {
      const { prepared, inserted } = this.bindArtifact(this.require(requestId), artifact);
      if (inserted) changed();
      return prepared;
    });
  }

  prepared(requestId: string): PreparedWorkIntent | undefined {
    return this.transaction(() => this.preparedRow(this.require(requestId)));
  }

  intake(requestId: string): WorkIntakeEnvelope {
    return this.transaction(() => parseWorkIntake(JSON.parse(this.require(requestId).intake_json)));
  }

  claim(requestId: string, expectedRevision: number): WorkClaim {
    return this.transaction((changed) => {
      const row = this.require(requestId);
      this.revision(row, expectedRevision);
      if (
        this.record(row).state !== 'queued' ||
        this.database.db.prepare('SELECT 1 FROM work_delivery_attempts WHERE request_id = ?').get(requestId)
      )
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      const claim = this.newClaim(row);
      changed();
      return claim;
    });
  }

  /** Called without an await immediately before the trusted runtime invokes the SDK seam. */
  enterSdk(claim: WorkClaim): void {
    this.transaction((changed) => {
      const attempt = this.attempt(claim);
      if (attempt.state !== 'claimed') throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      const row = this.require(claim.requestId);
      const record = this.record(row);
      if (record.state !== 'dispatching' || record.attemptId !== attempt.attempt_id)
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      this.database.db
        .prepare("UPDATE work_delivery_attempts SET state = 'invoking' WHERE attempt_id = ?")
        .run(attempt.attempt_id);
      changed();
    });
  }

  /** The SDK can await input handlers after entry. Recheck the same invoking claim without writing. */
  assertInvoking(claim: WorkClaim): void {
    this.transaction(() => {
      const attempt = this.attempt(claim);
      const record = this.record(this.require(claim.requestId));
      if (attempt.state !== 'invoking' || record.state !== 'dispatching' || record.attemptId !== claim.attemptId)
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    });
  }

  /** A bound object can outlive admission. Check the current claim without advancing continuity. */
  assertBoundAttempt(claim: WorkClaim, afterAppend: boolean): void {
    this.transaction(() => {
      const attempt = this.attempt(claim);
      const record = this.record(this.require(claim.requestId));
      if (
        !('attemptId' in record) ||
        record.attemptId !== claim.attemptId ||
        ('claimId' in record &&
          (record.claimId !== claim.claimId || record.artifactHash !== claim.prepared.artifactHash))
      )
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      if (afterAppend && attempt.state === 'visible' && record.state === 'visible') return;
      if (
        (attempt.state === 'invoking' && record.state === 'dispatching') ||
        (attempt.state === 'sdkAccepted' && record.state === 'sdkQueued') ||
        (attempt.state === 'handled' && record.state === 'handled') ||
        (attempt.state === 'unknown' && record.state === 'unknown')
      )
        return;
      throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    });
  }

  /** The service must revoke and join the actual predecessor before calling this port. */
  closeBeforeSdk(claim: WorkClaim, reason: 'CANCELLED_BEFORE_DELIVERY' | 'REJECTED' = 'REJECTED'): DeliveryResult {
    return this.transaction((changed) => {
      const attempt = this.attempt(claim);
      if (attempt.state !== 'claimed') throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      const row = this.require(claim.requestId);
      const prior = this.record(row);
      if (prior.state !== 'dispatching' || prior.attemptId !== attempt.attempt_id)
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      const fenceId = randomUUID();
      const record = WorkDeliveryRecordSchema.parse({
        ...this.base(prior),
        state: 'failed',
        reason,
        nonacceptance: {
          state: 'closedBeforeSdk',
          attemptId: attempt.attempt_id,
          fenceId,
          nonacceptance: 'noSdkInvocation',
        },
      });
      this.database.db
        .prepare("UPDATE work_delivery_attempts SET state = 'closed', fence_id = ? WHERE attempt_id = ?")
        .run(fenceId, attempt.attempt_id);
      this.save(row, record);
      changed();
      return projectWorkDelivery(record);
    });
  }

  failBeforeClaim(
    requestId: string,
    expectedRevision: number,
    reason: Extract<WorkDeliveryRecord, { state: 'failed' }>['reason'],
  ): DeliveryResult {
    return this.transaction((changed) => {
      const row = this.require(requestId);
      this.revision(row, expectedRevision);
      const prior = this.record(row);
      if (
        !['received', 'queued'].includes(prior.state) ||
        this.database.db.prepare('SELECT 1 FROM work_delivery_attempts WHERE request_id = ?').get(requestId)
      )
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      const record = WorkDeliveryRecordSchema.parse({
        ...this.base(prior),
        state: 'failed',
        reason,
        nonacceptance: { state: 'neverClaimed', attemptId: null, nonacceptance: 'noSdkInvocation' },
      });
      this.save(row, record);
      changed();
      return projectWorkDelivery(record);
    });
  }

  sdkAccepted(claim: WorkClaim): DeliveryResult {
    return this.runtimeUpdate(
      claim,
      (row, prior) =>
        WorkDeliveryRecordSchema.parse({
          ...this.base(prior),
          ...this.claimFields(claim),
          state: 'sdkQueued',
          queueEntryId: row.queue_entry_id,
          queueAcceptedAt: 'queueAcceptedAt' in prior ? prior.queueAcceptedAt : undefined,
          sdkAcceptedAt: this.now(prior),
        }),
      'sdkAccepted',
    );
  }

  assertAcceptedQueue(claims: readonly WorkClaim[]): void {
    this.transaction(() => this.queuePredecessors(claims));
  }

  /** Stages all durable writes before the owning SDK callback excludes the exact objects. */
  editAcceptedQueue(
    claims: readonly WorkClaim[],
    replacement: PreparedWorkIntent['artifact'] | undefined,
    exclude: () => void,
  ): WorkIntakeEnvelope | undefined {
    return this.transaction((changed) => {
      const predecessors = this.queuePredecessors(claims);
      for (const { row, prior } of predecessors) {
        const nonacceptance = {
          state: 'excludedFromSdkQueue',
          attemptId: prior.attemptId,
          fenceId: randomUUID(),
          nonacceptance: 'noSdkDelivery',
        } as const;
        this.database.db
          .prepare(
            "UPDATE work_delivery_attempts SET state = 'closed', fence_id = ?, proof_json = ? WHERE attempt_id = ?",
          )
          .run(nonacceptance.fenceId, workJson(nonacceptance), prior.attemptId);
        this.save(row, {
          ...this.base(prior),
          state: 'failed',
          reason: replacement ? 'SUPERSEDED' : 'CANCELLED_BEFORE_DELIVERY',
          nonacceptance,
        });
      }
      const intake = replacement && this.insertQueueReplacement(predecessors, replacement);
      exclude();
      changed();
      return intake;
    });
  }

  private queuePredecessors(claims: readonly WorkClaim[]) {
    const target = claims[0]?.prepared.intake.threadRef;
    if (!target || new Set(claims.map((claim) => claim.requestId)).size !== claims.length)
      throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    return claims.map((claim) => {
      const attempt = this.attempt(claim);
      const row = this.require(claim.requestId);
      this.assertTarget(row, target);
      const prior = this.record(row);
      if (
        attempt.state !== 'sdkAccepted' ||
        prior.state !== 'sdkQueued' ||
        prior.attemptId !== claim.attemptId ||
        prior.claimId !== claim.claimId ||
        prior.queueEntryId !== claim.queueEntryId ||
        prior.artifactHash !== claim.prepared.artifactHash
      )
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      return { row, prior };
    });
  }

  private insertQueueReplacement(
    predecessors: ReturnType<WorkDeliveriesRepository['queuePredecessors']>,
    artifact: PreparedWorkIntent['artifact'],
  ): WorkIntakeEnvelope {
    const intake = parseWorkIntake({
      ...artifact,
      requestId: randomUUID(),
      threadRef: predecessors[0].prior.threadRef,
      fileRefs: [],
      chips: [],
    });
    const prepared = prepareWorkIntent(intake, artifact);
    const acceptedAt = new Date().toISOString();
    const record = WorkDeliveryRecordSchema.parse({
      requestId: intake.requestId,
      threadRef: intake.threadRef,
      deliveryRevision: 1,
      receiptAt: acceptedAt,
      state: 'queued',
      queueEntryId: randomUUID(),
      queueAcceptedAt: acceptedAt,
    });
    if (record.state !== 'queued') throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    this.database.db
      .prepare(
        `INSERT INTO work_deliveries (request_id, owner_instance_id, thread_id, intake_json, intake_hash, prepared_json,
        record_json, delivery_revision, queue_entry_id, outbox_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(outbox_order), 0) + 1 FROM work_deliveries))`,
      )
      .run(
        intake.requestId,
        intake.threadRef.instanceId,
        intake.threadRef.threadId,
        workJson(intake),
        prepared.intakeHash,
        workJson(prepared),
        workJson(record),
        record.deliveryRevision,
        record.queueEntryId,
      );
    const link = this.database.db.prepare(
      'INSERT INTO work_queue_predecessors (predecessor_request_id, replacement_request_id, ordinal) VALUES (?, ?, ?)',
    );
    predecessors.forEach(({ row }, index) => link.run(row.request_id, intake.requestId, index));
    return intake;
  }

  handled(claim: WorkClaim): DeliveryResult {
    return this.runtimeUpdate(
      claim,
      (_row, prior) =>
        WorkDeliveryRecordSchema.parse({ ...this.base(prior), ...this.claimFields(claim), state: 'handled' }),
      'handled',
    );
  }

  /** Only an installed trusted T18 producer may call this after durable saved-entry verification. */
  visible(claim: WorkClaim, proof: WorkAppendProof): DeliveryResult {
    return this.runtimeUpdate(
      claim,
      (_row, prior) =>
        WorkDeliveryRecordSchema.parse({
          ...this.base(prior),
          ...this.claimFields(claim),
          state: 'visible',
          messageId: proof.messageId,
          visibleAt: proof.visibleAt,
          association: { kind: 'hostReceiptStore', proofId: proof.proofId },
        }),
      'visible',
      proof,
    );
  }

  recover(): void {
    this.transaction((changed) => {
      for (const row of this.database.db
        .prepare('SELECT * FROM work_deliveries WHERE tombstone = 0')
        .all() as DeliveryRow[]) {
        const prior = this.record(row);
        const next = recoverWorkDelivery(prior);
        if (next.deliveryRevision === prior.deliveryRevision) continue;
        this.save(row, next);
        this.database.db
          .prepare(
            "UPDATE work_delivery_attempts SET state = 'unknown' WHERE request_id = ? AND state IN ('claimed', 'invoking', 'sdkAccepted', 'handled')",
          )
          .run(row.request_id);
        changed();
      }
    });
  }

  /** Binding is obtained from the injected authenticated host issuer, never from a parsed request alone. */
  storeConfirmation(input: WorkRetryBinding): void {
    const binding = WorkRetryBindingSchema.parse(input);
    this.transaction((changed) => {
      if (this.persistConfirmation(binding)) changed();
    });
  }

  /** Trusted host consent plus a fresh transactional absence check; no ordinary drain can consume this reservation. */
  reserveAbsentRetry(input: unknown, consent: Extract<WorkRetryConsent, { mode: 'absent' }>): DeliveryResult {
    const intake = parseWorkIntake(input);
    if (consent.mode !== 'absent') throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
    const binding = WorkRetryBindingSchema.parse(consent.binding);
    const originalCanonical = workJson(parseWorkIntake(consent.originalIntake));
    return this.transaction((changed) => {
      if (workJson(intake) !== originalCanonical) throw new WorkDeliveryRejected('ID_CONFLICT');
      if (
        binding.requestId !== intake.requestId ||
        workJson(binding.threadRef) !== workJson(intake.threadRef) ||
        binding.previousAttemptId !== null ||
        binding.expectedDeliveryRevision !== 0 ||
        binding.threadRef.instanceId !== this.owner()
      )
        throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
      if (this.retired(intake.threadRef)) throw new WorkDeliveryRejected('TOMBSTONED');
      const prior = this.find(binding.requestId);
      if (prior) {
        this.compare(prior, intake);
        if (prior.retry_confirmation_id !== binding.confirmationId) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
        if (this.persistConfirmation(binding, originalCanonical))
          throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
        return projectWorkDelivery(this.record(prior));
      }
      if (this.sender(intake.requestId)) throw new WorkDeliveryRejected('ID_CONFLICT');
      const row = this.insertReceiver(intake, null, binding.confirmationId);
      this.persistConfirmation(binding, originalCanonical);
      changed();
      return projectWorkDelivery(this.record(row));
    });
  }

  /** Validated committed consumption remains a read-only operation even without a runtime installed. */
  retryReplay(input: WorkRetryBinding): DeliveryResult | undefined {
    const binding = WorkRetryBindingSchema.parse(input);
    return this.transaction(() => {
      const { confirmation, row } = this.retryConfirmation(binding);
      if (!confirmation.consumed_attempt_id) return undefined;
      this.claimFor(row, confirmation.consumed_attempt_id);
      return projectWorkDelivery(this.record(row));
    });
  }

  retry(input: WorkRetryBinding): WorkClaim & { consumption: 'first' | 'replay' } {
    const binding = WorkRetryBindingSchema.parse(input);
    return this.transaction((changed) => {
      const { confirmation, row } = this.retryConfirmation(binding);
      if (confirmation.consumed_attempt_id)
        return { ...this.claimFor(row, confirmation.consumed_attempt_id), consumption: 'replay' as const };
      this.revision(row, binding.expectedDeliveryRevision);
      const prior = this.record(row);
      const reservedAbsence =
        prior.state === 'received' &&
        row.retry_confirmation_id === binding.confirmationId &&
        binding.previousAttemptId === null;
      const eligible = reservedAbsence
        ? !this.hasAttempt(binding.requestId)
        : prior.state === 'failed' &&
          prior.reason !== 'SUPERSEDED' &&
          prior.nonacceptance.attemptId === binding.previousAttemptId &&
          this.validPredecessor(prior);
      if (!eligible) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      const claim = this.newClaim(row);
      this.consumeConfirmation(binding, claim);
      changed();
      return { ...claim, consumption: 'first' as const };
    });
  }

  tombstone(requestId: string): void {
    this.transaction((changed) => {
      const row = this.find(requestId);
      if (!row || row.tombstone) return;
      this.scrub(requestId);
      changed();
    });
  }

  private scrub(requestId: string): void {
    this.database.db
      .prepare(
        "UPDATE work_deliveries SET tombstone = 1, intake_json = '{}', prepared_json = NULL WHERE request_id = ?",
      )
      .run(requestId);
    this.database.db
      .prepare("DELETE FROM work_delivery_confirmations WHERE json_extract(binding_json, '$.requestId') = ?")
      .run(requestId);
    this.database.db
      .prepare("UPDATE work_sender_intents SET intake_json = '{}' WHERE request_id = ? AND observation_json IS NULL")
      .run(requestId);
  }

  private transaction<T>(operation: (changed: () => void) => T, beforeWitness?: () => void): T {
    return this.database.durable(() =>
      this.database.db
        .transaction(() => {
          this.continuity.assert(this.database.db);
          let dirty = false;
          const result = operation(() => {
            dirty = true;
          });
          if (dirty) {
            // The main transaction can still roll back without moving the witness at this cut.
            beforeWitness?.();
            this.continuity.advance(this.database.db);
          }
          return result;
        })
        .immediate(),
    );
  }

  private unavailable(): never {
    throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
  }

  private owner(): string {
    return this.continuity.assert(this.database.db).ownerInstanceId;
  }

  private retired(target: VoiceThreadRef): boolean {
    return !!this.database.db
      .prepare('SELECT 1 FROM work_delivery_retired_targets WHERE owner_instance_id = ? AND thread_id = ?')
      .get(target.instanceId, target.threadId);
  }

  private scopeFor(intake: WorkIntakeEnvelope, actor: string): ReceiverScope {
    return receiverScopeSchema.parse({ actor, requestId: intake.requestId, threadRef: intake.threadRef });
  }

  private receiverScope({ actor, requestId, threadRef }: ReceiverScope): ReceiverScope {
    return { actor, requestId, threadRef };
  }

  private retryScope(input: RetryScope): RetryScope {
    const scope = receiverScopeSchema.parse(this.receiverScope(input));
    const binding = WorkRetryBindingSchema.parse(input.binding);
    if (
      binding.callerId !== scope.actor ||
      binding.requestId !== scope.requestId ||
      workJson(binding.threadRef) !== workJson(scope.threadRef)
    )
      this.unavailable();
    return { ...scope, binding };
  }

  private scopedReceiver(scope: ReceiverScope, assertAccess: WorkGuard<ReceiverScope>): DeliveryRow | undefined {
    assertWorkGuard(assertAccess, this.receiverScope(scope));
    if (scope.threadRef.instanceId !== this.owner() || this.retired(scope.threadRef)) this.unavailable();
    const row = this.find(scope.requestId);
    const sender = this.sender(scope.requestId);
    if (!row) {
      if (sender) this.unavailable();
      return undefined;
    }
    if (
      row.tombstone ||
      row.actor !== scope.actor ||
      row.owner_instance_id !== scope.threadRef.instanceId ||
      row.thread_id !== scope.threadRef.threadId
    )
      this.unavailable();
    if (sender) this.retainedSender(scope.requestId, scope.actor, sender);
    return row;
  }

  private verifyOriginal(scope: ReceiverScope, original?: VerifiedOriginal): WorkIntakeEnvelope {
    if (!original) this.unavailable();
    const intake = this.originalIntake(scope, original);
    assertWorkGuard(original.assertOriginal, { ...this.receiverScope(scope), originalIntake: intake });
    return intake;
  }

  private originalIntake(scope: ReceiverScope, original: VerifiedOriginal): WorkIntakeEnvelope {
    let intake: WorkIntakeEnvelope;
    try {
      intake = parseWorkIntake(original.intake);
    } catch {
      this.unavailable();
    }
    if (workJson(this.scopeFor(intake, scope.actor)) !== workJson(this.receiverScope(scope))) this.unavailable();
    return intake;
  }

  private pendingCandidate(scope: RetryScope, row: DeliveryRow | undefined, mode: WorkPendingRetryAuthority['mode']) {
    const { expectedDeliveryRevision, previousAttemptId } = scope.binding;
    if (mode.kind === 'absent') {
      if (row || expectedDeliveryRevision !== 0 || previousAttemptId !== null)
        throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
      return { intake: this.originalIntake(scope, mode.original), artifact: undefined };
    }
    if (mode.kind !== 'received') throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
    if (!row) this.unavailable();
    const candidate = this.retryCandidate(row, expectedDeliveryRevision);
    if (candidate.kind !== 'received' || candidate.previousAttemptId !== previousAttemptId)
      throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
    return { intake: candidate.intake, artifact: this.preparedRow(row)?.artifact };
  }

  private assertPending(
    scope: RetryScope,
    originalIntake: WorkIntakeEnvelope,
    authority: WorkPendingRetryAuthority,
  ): void {
    const { deadline, mode, assertPendingProof } = authority;
    const receiver = this.receiverScope(scope);
    if (mode.kind === 'absent') assertWorkGuard(mode.original.assertOriginal, { ...receiver, originalIntake });
    assertWorkGuard(assertPendingProof, {
      ...receiver,
      binding: scope.binding,
      mode: mode.kind,
      originalIntake,
      deadline,
    });
    if (!Number.isFinite(deadline) || Date.now() >= deadline) throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
  }

  private retryCandidate(row: DeliveryRow, expectedRevision: number): WorkRetryCandidate {
    if (
      row.delivery_revision !== expectedRevision ||
      (row.retry_confirmation_id && !this.confirmation(row.retry_confirmation_id)?.consumed_attempt_id)
    )
      return { kind: 'blocked' };
    const prior = this.record(row);
    if (prior.state !== 'failed' || prior.reason === 'SUPERSEDED' || !this.validPredecessor(prior))
      return { kind: 'blocked' };
    return {
      kind: 'received',
      previousAttemptId: prior.nonacceptance.attemptId,
      intake: parseWorkIntake(JSON.parse(row.intake_json)),
    };
  }

  private validPredecessor(prior: Extract<WorkDeliveryRecord, { state: 'failed' }>): boolean {
    const proof = prior.nonacceptance;
    if (proof.state === 'excludedFromSdkQueue') return false;
    if (proof.state === 'closedBeforeSdk') {
      const closed = this.database.db
        .prepare('SELECT state, fence_id FROM work_delivery_attempts WHERE attempt_id = ? AND request_id = ?')
        .get(proof.attemptId, prior.requestId) as { state: string; fence_id: string } | undefined;
      return closed?.state === 'closed' && closed.fence_id === proof.fenceId;
    }
    return !this.hasAttempt(prior.requestId);
  }

  private hasAttempt(requestId: string): boolean {
    return !!this.database.db.prepare('SELECT 1 FROM work_delivery_attempts WHERE request_id = ?').get(requestId);
  }

  private consumedRetry(scope: RetryScope, row: DeliveryRow | undefined): DeliveryResult | undefined {
    if (!row) return undefined;
    const confirmation = this.confirmation(scope.binding.confirmationId);
    if (!confirmation?.consumed_attempt_id || confirmation.binding_json !== workJson(scope.binding)) return undefined;
    if (
      confirmation.original_intake_json !==
      (row.retry_confirmation_id === scope.binding.confirmationId ? row.intake_json : null)
    )
      this.unavailable();
    this.claimFor(row, confirmation.consumed_attempt_id);
    return projectWorkDelivery(this.record(row));
  }

  private consumeConfirmation(binding: WorkRetryBinding, claim: WorkClaim): void {
    const consumed = this.database.db
      .prepare(
        'UPDATE work_delivery_confirmations SET consumed_attempt_id = ? WHERE confirmation_id = ? AND consumed_attempt_id IS NULL',
      )
      .run(claim.attemptId, binding.confirmationId);
    if (consumed.changes !== 1) throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
  }

  private insertReceiver(
    intake: WorkIntakeEnvelope,
    actor: string | null,
    confirmationId: string | null = null,
  ): DeliveryRow {
    const record: WorkDeliveryRecord = {
      requestId: intake.requestId,
      threadRef: intake.threadRef,
      state: 'received',
      receiptAt: new Date().toISOString(),
      deliveryRevision: 0,
    };
    const canonical = workJson(intake);
    this.database.db
      .prepare(
        `INSERT INTO work_deliveries
         (request_id, owner_instance_id, thread_id, intake_json, intake_hash, record_json, delivery_revision, actor, retry_confirmation_id)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        intake.requestId,
        intake.threadRef.instanceId,
        intake.threadRef.threadId,
        canonical,
        workHash(canonical),
        workJson(record),
        actor,
        confirmationId,
      );
    return this.require(intake.requestId);
  }

  private enqueue(row: DeliveryRow, expectedRevision: number): DeliveryResult {
    const prior = this.record(row);
    this.revision(row, expectedRevision);
    if (prior.state !== 'received' || row.retry_confirmation_id) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    const queueEntryId = randomUUID();
    const record = WorkDeliveryRecordSchema.parse({
      ...prior,
      state: 'queued',
      deliveryRevision: prior.deliveryRevision + 1,
      queueEntryId,
      queueAcceptedAt: this.now(prior),
    });
    this.setOutboxEntry(row.request_id, queueEntryId);
    this.save(row, record);
    return projectWorkDelivery(record);
  }

  private setOutboxEntry(requestId: string, queueEntryId: string): void {
    this.database.db
      .prepare(
        'UPDATE work_deliveries SET queue_entry_id = ?, outbox_order = (SELECT COALESCE(MAX(outbox_order), 0) + 1 FROM work_deliveries) WHERE request_id = ?',
      )
      .run(queueEntryId, requestId);
  }

  private bindArtifact(row: DeliveryRow, artifact: unknown): { prepared: PreparedWorkIntent; inserted: boolean } {
    const prepared = prepareWorkIntent(parseWorkIntake(JSON.parse(row.intake_json)), artifact);
    const canonical = workJson(prepared);
    if (row.prepared_json) {
      if (row.prepared_json !== canonical) throw new WorkDeliveryRejected('ID_CONFLICT');
      return { prepared, inserted: false };
    }
    const record = this.record(row);
    if (
      !['received', 'queued'].includes(record.state) &&
      !(record.state === 'failed' && record.nonacceptance.state === 'neverClaimed')
    )
      throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    this.database.db
      .prepare('UPDATE work_deliveries SET prepared_json = ? WHERE request_id = ?')
      .run(canonical, row.request_id);
    return { prepared, inserted: true };
  }

  private retryConfirmation(binding: WorkRetryBinding) {
    const confirmation = this.confirmation(binding.confirmationId);
    if (!confirmation || confirmation.binding_json !== workJson(binding))
      throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
    const row = this.require(binding.requestId);
    this.assertTarget(row, binding.threadRef);
    if (row.retry_confirmation_id === binding.confirmationId) {
      if (confirmation.original_intake_json === null || confirmation.original_intake_json !== row.intake_json)
        throw new WorkDeliveryRejected('ID_CONFLICT');
    } else if (confirmation.original_intake_json !== null) throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
    return { confirmation, row };
  }

  private confirmation(confirmationId: string) {
    return this.database.db
      .prepare(
        'SELECT binding_json, original_intake_json, consumed_attempt_id FROM work_delivery_confirmations WHERE confirmation_id = ?',
      )
      .get(confirmationId) as
      { binding_json: string; original_intake_json: string | null; consumed_attempt_id: string | null } | undefined;
  }

  private persistConfirmation(binding: WorkRetryBinding, originalCanonical: string | null = null): boolean {
    const prior = this.database.db
      .prepare('SELECT binding_json, original_intake_json FROM work_delivery_confirmations WHERE confirmation_id = ?')
      .get(binding.confirmationId) as { binding_json: string; original_intake_json: string | null } | undefined;
    if (prior) {
      if (prior.binding_json !== workJson(binding) || prior.original_intake_json !== originalCanonical)
        throw new WorkDeliveryRejected('ID_CONFLICT');
      return false;
    }
    this.database.db
      .prepare('INSERT INTO work_delivery_confirmations VALUES (?, ?, ?, NULL)')
      .run(binding.confirmationId, workJson(binding), originalCanonical);
    return true;
  }

  private runtimeUpdate(
    claim: WorkClaim,
    next: (row: DeliveryRow, prior: WorkDeliveryRecord) => WorkDeliveryRecord,
    state: AttemptRow['state'],
    proof?: WorkAppendProof,
  ): DeliveryResult {
    return this.transaction((changed) => {
      const attempt = this.attempt(claim);
      const row = this.require(claim.requestId);
      const prior = this.record(row);
      if (prior.state === 'visible') return projectWorkDelivery(prior);
      if (
        !['invoking', 'sdkAccepted', 'handled', 'unknown'].includes(attempt.state) ||
        !('attemptId' in prior) ||
        prior.attemptId !== claim.attemptId
      )
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      if (state !== 'visible' && attempt.state !== 'invoking') throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      const record = next(row, prior);
      this.database.db
        .prepare('UPDATE work_delivery_attempts SET state = ?, proof_json = ? WHERE attempt_id = ?')
        .run(state, proof ? workJson(proof) : null, claim.attemptId);
      this.save(row, record);
      changed();
      return projectWorkDelivery(record);
    });
  }

  private newClaim(row: DeliveryRow): WorkClaim {
    const prepared = this.preparedRow(row);
    if (!prepared) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    const prior = this.record(row);
    const base = this.base(prior);
    const queueEntryId = row.queue_entry_id ?? randomUUID();
    if (!row.queue_entry_id) {
      this.setOutboxEntry(row.request_id, queueEntryId);
      base.queueAcceptedAt = this.now(prior);
    }
    const claim = { requestId: row.request_id, attemptId: randomUUID(), claimId: randomUUID(), queueEntryId, prepared };
    this.database.db
      .prepare(
        "INSERT INTO work_delivery_attempts (attempt_id, request_id, claim_id, artifact_hash, state) VALUES (?, ?, ?, ?, 'claimed')",
      )
      .run(claim.attemptId, claim.requestId, claim.claimId, prepared.artifactHash);
    this.save(row, WorkDeliveryRecordSchema.parse({ ...base, ...this.claimFields(claim), state: 'dispatching' }));
    return claim;
  }

  private claimFor(row: DeliveryRow, attemptId: string): WorkClaim {
    const attempt = this.database.db
      .prepare('SELECT * FROM work_delivery_attempts WHERE request_id = ? AND attempt_id = ?')
      .get(row.request_id, attemptId) as AttemptRow | undefined;
    const prepared = this.preparedRow(row);
    if (!attempt || !prepared || !row.queue_entry_id || attempt.artifact_hash !== prepared.artifactHash)
      throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    return {
      requestId: row.request_id,
      attemptId,
      claimId: attempt.claim_id,
      queueEntryId: row.queue_entry_id,
      prepared,
    };
  }

  private attempt(claim: WorkClaim): AttemptRow {
    const attempt = this.database.db
      .prepare('SELECT * FROM work_delivery_attempts WHERE request_id = ? AND attempt_id = ?')
      .get(claim.requestId, claim.attemptId) as AttemptRow | undefined;
    const row = this.require(claim.requestId);
    const prepared = this.preparedRow(row);
    if (
      !attempt ||
      !prepared ||
      attempt.claim_id !== claim.claimId ||
      row.queue_entry_id !== claim.queueEntryId ||
      attempt.artifact_hash !== prepared.artifactHash ||
      workJson(prepared) !== workJson(claim.prepared)
    )
      throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
    return attempt;
  }

  private preparedRow(row: DeliveryRow): PreparedWorkIntent | undefined {
    if (!row.prepared_json) return undefined;
    const saved = JSON.parse(row.prepared_json) as PreparedWorkIntent;
    const prepared = prepareWorkIntent(parseWorkIntake(JSON.parse(row.intake_json)), saved.artifact);
    if (workJson(prepared) !== row.prepared_json) throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
    return prepared;
  }

  private save(row: DeliveryRow, record: WorkDeliveryRecord): void {
    const valid = WorkDeliveryRecordSchema.parse(record);
    if (valid.deliveryRevision !== row.delivery_revision + 1) throw new WorkDeliveryRejected('REVISION_CONFLICT');
    const result = this.database.db
      .prepare(
        'UPDATE work_deliveries SET record_json = ?, delivery_revision = ? WHERE request_id = ? AND delivery_revision = ?',
      )
      .run(workJson(valid), valid.deliveryRevision, row.request_id, row.delivery_revision);
    if (result.changes !== 1) throw new WorkDeliveryRejected('REVISION_CONFLICT');
    if (this.sender(row.request_id)) this.updateSender(projectWorkDelivery(valid));
  }

  private find(requestId: string): DeliveryRow | undefined {
    return this.database.db.prepare('SELECT * FROM work_deliveries WHERE request_id = ?').get(requestId) as
      DeliveryRow | undefined;
  }
  private require(requestId: string): DeliveryRow {
    const row = this.find(requestId);
    if (!row) throw new WorkDeliveryRejected('NOT_FOUND');
    if (row.tombstone) throw new WorkDeliveryRejected('TOMBSTONED');
    return row;
  }
  private record(row: DeliveryRow): WorkDeliveryRecord {
    if (row.tombstone) throw new WorkDeliveryRejected('TOMBSTONED');
    return WorkDeliveryRecordSchema.parse(JSON.parse(row.record_json));
  }
  private revision(row: DeliveryRow, expected: number): void {
    if (row.delivery_revision !== expected) throw new WorkDeliveryRejected('REVISION_CONFLICT');
  }
  private assertTarget(row: DeliveryRow, ref: VoiceThreadRef): void {
    if (row.owner_instance_id !== ref.instanceId || row.thread_id !== ref.threadId)
      throw new WorkDeliveryRejected('ID_CONFLICT');
    if (row.tombstone) throw new WorkDeliveryRejected('TOMBSTONED');
  }
  private compare(row: DeliveryRow, intake: WorkIntakeEnvelope): void {
    this.assertTarget(row, intake.threadRef);
    if (row.intake_json !== workJson(intake)) throw new WorkDeliveryRejected('ID_CONFLICT');
  }
  private claimFields(claim: WorkClaim) {
    return { attemptId: claim.attemptId, claimId: claim.claimId, artifactHash: claim.prepared.artifactHash };
  }
  private base(record: WorkDeliveryRecord) {
    return {
      requestId: record.requestId,
      threadRef: record.threadRef,
      receiptAt: record.receiptAt,
      deliveryRevision: record.deliveryRevision + 1,
      ...('queueAcceptedAt' in record && record.queueAcceptedAt ? { queueAcceptedAt: record.queueAcceptedAt } : {}),
    };
  }
  private now(record: WorkDeliveryRecord): string {
    return new Date(
      Math.max(
        Date.now(),
        Date.parse(record.receiptAt),
        'queueAcceptedAt' in record && record.queueAcceptedAt ? Date.parse(record.queueAcceptedAt) : 0,
      ),
    ).toISOString();
  }

  private sender(requestId: string): SenderRow | undefined {
    return this.database.db.prepare('SELECT * FROM work_sender_intents WHERE request_id = ?').get(requestId) as
      SenderRow | undefined;
  }
  private unconfirmedSender(intake: WorkIntakeEnvelope): DeliveryResult {
    return {
      requestId: intake.requestId,
      threadRef: intake.threadRef,
      deliveryRevision: 0,
      receipt: 'notConfirmed',
      status: 'unknown',
      reason: 'REPLY_LOST',
      retry: 'blockedUnknown',
    };
  }
  private senderProjection(requestId: string, sender: SenderRow): DeliveryResult {
    return sender.observation_json === null
      ? projectWorkDelivery(this.record(this.require(requestId)))
      : DeliveryResultSchema.parse(JSON.parse(sender.observation_json));
  }
  private parseSender(intake: WorkIntakeEnvelope, input: WorkSender): WorkSender {
    const sender = workSenderSchema.parse(input);
    if (
      sender.original.selectedTarget !== 'current' &&
      workJson(sender.original.selectedTarget) !== workJson(intake.threadRef)
    )
      this.unavailable();
    return sender;
  }
  private retainedSender(requestId: string, callerId: string, row: SenderRow) {
    const receiver = this.find(requestId);
    // Local sender payload is scrubbed on retirement. Never parse it before checking its paired receipt.
    if (row.observation_json === null ? !receiver || receiver.tombstone : receiver) this.unavailable();
    const sender = workSenderSchema.parse(JSON.parse(row.original_json));
    if (
      sender.original.callerId !== callerId ||
      sender.authority.session.voiceChatRef.instanceId !== this.owner() ||
      workJson(sender.authority.session.voiceChatRef) !== row.voice_chat_ref_json ||
      this.original(sender) !== row.original_json
    )
      this.unavailable();
    const intake = parseWorkIntake(JSON.parse(row.intake_json));
    this.parseSender(intake, sender);
    if (intake.requestId !== requestId || workJson(intake) !== row.intake_json || this.retired(intake.threadRef))
      this.unavailable();
    if (
      receiver &&
      (receiver.owner_instance_id !== intake.threadRef.instanceId ||
        receiver.thread_id !== intake.threadRef.threadId ||
        (receiver.actor !== null && receiver.actor !== callerId) ||
        receiver.intake_json !== row.intake_json ||
        receiver.intake_hash !== workHash(row.intake_json))
    )
      this.unavailable();
    return { ...sender, intake };
  }
  private original(sender: WorkSender): string {
    return workJson({ original: workOriginalSchema.parse(sender.original), authority: sender.authority });
  }
  private compareSender(intake: WorkIntakeEnvelope, sender: WorkSender): void {
    const prior = this.sender(intake.requestId);
    if (prior?.observation_json === null) this.require(intake.requestId);
    if (!prior || prior.original_json !== this.original(sender) || prior.intake_json !== workJson(intake))
      throw new WorkDeliveryRejected('ID_CONFLICT');
  }
  private insertSender(intake: WorkIntakeEnvelope, sender: WorkSender, delivery: DeliveryResult, local = false): void {
    this.database.db
      .prepare('INSERT INTO work_sender_intents VALUES (?, ?, ?, ?, ?, 0)')
      .run(
        intake.requestId,
        this.original(sender),
        workJson(intake),
        local ? null : workJson(delivery),
        workJson(sender.authority.session.voiceChatRef),
      );
    this.appendHandoff(intake, sender, delivery.status);
  }
  private appendHandoff(intake: WorkIntakeEnvelope, sender: WorkSender, status: DeliveryResult['status']): void {
    this.history.appendHandoff(this.database.db, sender.authority, {
      text: intake.text,
      handoff: { requestId: intake.requestId, threadRef: intake.threadRef, status },
    });
  }
  private updateSender(delivery: DeliveryResult): void {
    const sender = this.sender(delivery.requestId);
    if (!sender) throw new WorkDeliveryRejected('NOT_FOUND');
    const revision = sender.voice_chat_ref_json
      ? this.history.updateHandoffStatus(
          this.database.db,
          JSON.parse(sender.voice_chat_ref_json) as VoiceChatRef,
          delivery.requestId,
          sender.handoff_revision,
          delivery.status,
        )
      : sender.handoff_revision;
    this.database.db
      .prepare('UPDATE work_sender_intents SET observation_json = ?, handoff_revision = ? WHERE request_id = ?')
      .run(sender.observation_json === null ? null : workJson(delivery), revision, delivery.requestId);
  }
}
