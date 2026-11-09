import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  DeliveryResultSchema,
  VoiceThreadRefSchema,
  WorkDeliveryRecordSchema,
  WorkRetryBindingSchema,
  WorkRequestIdSchema,
  type DeliveryResult,
  type PreparedWorkIntent,
  type VoiceChatRef,
  type WorkDeliveryRecord,
  type WorkIntakeEnvelope,
  type WorkRetryBinding,
} from '@pi-kit/protocol';
import { DatabaseService } from './database.service';
import { VoiceHistoryRepository } from './voice-history.repository';
import type { VoicePluginAuthority } from './voice-session.repository';
import { WorkDeliveryContinuityService } from './work-delivery-continuity.service';
import {
  parseWorkIntake,
  prepareWorkIntent,
  WorkDeliveryRejected,
  workHash,
  workJson,
  workOriginalSchema,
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
}
interface AttemptRow {
  attempt_id: string;
  request_id: string;
  claim_id: string;
  artifact_hash: string;
  state: 'claimed' | 'invoking' | 'sdkAccepted' | 'handled' | 'visible' | 'closed' | 'unknown';
  fence_id: string | null;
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

  receive(input: unknown, sender?: WorkSender): DeliveryResult {
    const intake = parseWorkIntake(input);
    return this.transaction((changed) => {
      const prior = this.find(intake.requestId);
      if (prior) {
        this.compare(prior, intake);
        if (sender) this.compareSender(intake, sender);
        return projectWorkDelivery(this.record(prior));
      }
      if (this.sender(intake.requestId)) throw new WorkDeliveryRejected('ID_CONFLICT');
      const owner = this.continuity.assert(this.database.db).ownerInstanceId;
      if (intake.threadRef.instanceId !== owner) throw new WorkDeliveryRejected('ID_CONFLICT');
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
        (request_id, owner_instance_id, thread_id, intake_json, intake_hash, record_json, delivery_revision)
        VALUES (?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          intake.requestId,
          intake.threadRef.instanceId,
          intake.threadRef.threadId,
          canonical,
          workHash(canonical),
          workJson(record),
        );
      const delivery = projectWorkDelivery(record);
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
        return previous.observation_json
          ? DeliveryResultSchema.parse(JSON.parse(previous.observation_json))
          : projectWorkDelivery(this.record(this.require(intake.requestId)));
      }
      if (
        this.find(intake.requestId) ||
        intake.threadRef.instanceId === this.continuity.assert(this.database.db).ownerInstanceId
      )
        throw new WorkDeliveryRejected('ID_CONFLICT');
      const delivery: DeliveryResult = {
        requestId: intake.requestId,
        threadRef: intake.threadRef,
        deliveryRevision: 0,
        receipt: 'notConfirmed',
        status: 'unknown',
        reason: 'REPLY_LOST',
        retry: 'blockedUnknown',
      };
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
      return sender.observation_json
        ? DeliveryResultSchema.parse(JSON.parse(sender.observation_json))
        : projectWorkDelivery(this.record(this.require(requestId)));
    });
  }

  queue(requestId: string, expectedRevision: number): DeliveryResult {
    return this.transaction((changed) => {
      const row = this.require(requestId);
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
      this.database.db
        .prepare(
          'UPDATE work_deliveries SET queue_entry_id = ?, outbox_order = (SELECT COALESCE(MAX(outbox_order), 0) + 1 FROM work_deliveries) WHERE request_id = ?',
        )
        .run(queueEntryId, requestId);
      this.save(row, record);
      changed();
      return projectWorkDelivery(record);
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
      const row = this.require(requestId);
      const prepared = prepareWorkIntent(parseWorkIntake(JSON.parse(row.intake_json)), artifact);
      if (row.prepared_json) {
        if (row.prepared_json !== workJson(prepared)) throw new WorkDeliveryRejected('ID_CONFLICT');
        return prepared;
      }
      const record = this.record(row);
      if (
        !['received', 'queued'].includes(record.state) &&
        !(record.state === 'failed' && record.nonacceptance.state === 'neverClaimed')
      )
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      this.database.db
        .prepare('UPDATE work_deliveries SET prepared_json = ? WHERE request_id = ?')
        .run(workJson(prepared), requestId);
      changed();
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
        binding.threadRef.instanceId !== this.continuity.assert(this.database.db).ownerInstanceId
      )
        throw new WorkDeliveryRejected('UNCONFIRMED_RETRY');
      const prior = this.find(binding.requestId);
      if (prior) {
        this.compare(prior, intake);
        if (prior.retry_confirmation_id !== binding.confirmationId) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
        if (this.persistConfirmation(binding, originalCanonical))
          throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
        return projectWorkDelivery(this.record(prior));
      }
      if (this.sender(intake.requestId)) throw new WorkDeliveryRejected('ID_CONFLICT');
      const canonical = workJson(intake);
      const record: WorkDeliveryRecord = {
        requestId: intake.requestId,
        threadRef: intake.threadRef,
        state: 'received',
        receiptAt: new Date().toISOString(),
        deliveryRevision: 0,
      };
      this.database.db
        .prepare(
          `INSERT INTO work_deliveries
        (request_id, owner_instance_id, thread_id, intake_json, intake_hash, record_json, delivery_revision, retry_confirmation_id)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          intake.requestId,
          intake.threadRef.instanceId,
          intake.threadRef.threadId,
          canonical,
          workHash(canonical),
          workJson(record),
          binding.confirmationId,
        );
      this.persistConfirmation(binding, originalCanonical);
      changed();
      return projectWorkDelivery(record);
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
      if (
        !reservedAbsence &&
        (prior.state !== 'failed' ||
          prior.reason === 'SUPERSEDED' ||
          prior.nonacceptance.state === 'excludedFromSdkQueue' ||
          prior.nonacceptance.attemptId !== binding.previousAttemptId)
      )
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      if (prior.state === 'failed' && prior.nonacceptance.state === 'closedBeforeSdk') {
        const closed = this.database.db
          .prepare('SELECT state, fence_id FROM work_delivery_attempts WHERE attempt_id = ? AND request_id = ?')
          .get(prior.nonacceptance.attemptId, binding.requestId) as { state: string; fence_id: string } | undefined;
        if (closed?.state !== 'closed' || closed.fence_id !== prior.nonacceptance.fenceId)
          throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      } else if (
        this.database.db.prepare('SELECT 1 FROM work_delivery_attempts WHERE request_id = ?').get(binding.requestId)
      )
        throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
      const claim = this.newClaim(row);
      this.database.db
        .prepare('UPDATE work_delivery_confirmations SET consumed_attempt_id = ? WHERE confirmation_id = ?')
        .run(claim.attemptId, binding.confirmationId);
      changed();
      return { ...claim, consumption: 'first' as const };
    });
  }

  tombstone(requestId: string): void {
    this.transaction((changed) => {
      const row = this.find(requestId);
      if (!row || row.tombstone) return;
      this.database.db
        .prepare(
          "UPDATE work_deliveries SET tombstone = 1, intake_json = '{}', prepared_json = NULL WHERE request_id = ?",
        )
        .run(requestId);
      this.database.db
        .prepare("DELETE FROM work_delivery_confirmations WHERE json_extract(binding_json, '$.requestId') = ?")
        .run(requestId);
      // The receiver retains identity/hash; the paired local sender retains only authority and handoff linkage.
      this.database.db
        .prepare("UPDATE work_sender_intents SET intake_json = '{}' WHERE request_id = ? AND observation_json IS NULL")
        .run(requestId);
      changed();
    });
  }

  private transaction<T>(operation: (changed: () => void) => T): T {
    return this.database.durable(() =>
      this.database.db
        .transaction(() => {
          this.continuity.assert(this.database.db);
          let dirty = false;
          const result = operation(() => {
            dirty = true;
          });
          if (dirty) this.continuity.advance(this.database.db);
          return result;
        })
        .immediate(),
    );
  }

  private retryConfirmation(binding: WorkRetryBinding) {
    const confirmation = this.database.db
      .prepare(
        'SELECT binding_json, original_intake_json, consumed_attempt_id FROM work_delivery_confirmations WHERE confirmation_id = ?',
      )
      .get(binding.confirmationId) as
      | {
          binding_json: string;
          original_intake_json: string | null;
          consumed_attempt_id: string | null;
        }
      | undefined;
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
      this.database.db
        .prepare(
          'UPDATE work_deliveries SET queue_entry_id = ?, outbox_order = (SELECT COALESCE(MAX(outbox_order), 0) + 1 FROM work_deliveries) WHERE request_id = ?',
        )
        .run(queueEntryId, row.request_id);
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
    if (!attempt || !prepared || !row.queue_entry_id) throw new WorkDeliveryRejected('UNSAFE_ATTEMPT');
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

  private sender(requestId: string) {
    return this.database.db.prepare('SELECT * FROM work_sender_intents WHERE request_id = ?').get(requestId) as
      | {
          original_json: string;
          intake_json: string;
          observation_json: string | null;
          voice_chat_ref_json: string | null;
          handoff_revision: number;
        }
      | undefined;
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
    this.history.appendHandoff(this.database.db, sender.authority, {
      text: intake.text,
      handoff: { requestId: intake.requestId, threadRef: intake.threadRef, status: delivery.status },
    });
    this.database.db
      .prepare('INSERT INTO work_sender_intents VALUES (?, ?, ?, ?, ?, 0)')
      .run(
        intake.requestId,
        this.original(sender),
        workJson(intake),
        local ? null : workJson(delivery),
        workJson(sender.authority.session.voiceChatRef),
      );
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
