import { Injectable } from '@nestjs/common';
import {
  DeliveryResultSchema,
  type DeliveryResult,
  type WorkIntakeEnvelope,
  type VoiceChatRef,
  type SessionRef,
} from '@pi-kit/protocol';
import { DatabaseService } from './database.service';
import { VoiceHistoryRepository } from './voice-history.repository';
import type { VoicePluginAuthority } from './voice-session.repository';
import {
  assertWorkGuard,
  parseWorkIntake,
  workJson,
  WorkDeliveryRejected,
  type ReceiverScope,
  type WorkGuard,
  type WorkOriginal,
} from './work-deliveries.schema';

export interface WorkSender {
  original: WorkOriginal;
  authority: VoicePluginAuthority;
}
export interface WorkReceiverAuthority {
  actor: string;
  source?: 'voice' | 'workbench';
  sender?: WorkSender;
  assertAccess: WorkGuard<ReceiverScope>;
}
export interface WorkAdmissionResult {
  kind: 'accepted' | 'observed';
  delivery: DeliveryResult;
}
interface Row {
  request_id: string;
  intake_json: string;
  actor: string;
  source: 'voice' | 'workbench';
  sender_json: string | null;
  observation_json: string;
}

/** Retains ordinary request bindings. It makes no claim about execution or backup continuity. */
@Injectable()
export class WorkDeliveriesRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly history: VoiceHistoryRepository,
  ) {}

  private row(id: string): Promise<Row | undefined> {
    return this.database.db.prepare('SELECT * FROM work_delivery_observations WHERE request_id = ?').get(id) as Promise<
      Row | undefined
    >;
  }
  async receiveAndQueue(input: WorkIntakeEnvelope, authority: WorkReceiverAuthority): Promise<WorkAdmissionResult> {
    return this.admit(input, authority);
  }
  async prepareSenderOnce(
    input: WorkIntakeEnvelope,
    sender: WorkSender,
    assertAccess: WorkGuard<ReceiverScope>,
  ): Promise<WorkAdmissionResult> {
    return this.admit(input, { actor: sender.original.callerId, sender, assertAccess });
  }
  private async admit(input: WorkIntakeEnvelope, authority: WorkReceiverAuthority): Promise<WorkAdmissionResult> {
    const intake = parseWorkIntake(input);
    const scope = { actor: authority.actor, requestId: intake.requestId, threadRef: intake.threadRef };
    return this.database.db
      .transaction(async () => {
        await assertWorkGuard(authority.assertAccess, scope);
        const existing = await this.row(intake.requestId);
        if (existing) {
          if (
            existing.actor !== authority.actor ||
            existing.intake_json !== workJson(intake) ||
            (authority.sender && existing.sender_json !== workJson(authority.sender))
          )
            throw new WorkDeliveryRejected('ID_CONFLICT');
          return {
            kind: 'observed' as const,
            delivery: DeliveryResultSchema.parse(JSON.parse(existing.observation_json)),
          };
        }
        // A v1 binding is historical; absence from the new table must never silently replay it.
        const legacy = await this.database.db
          .prepare(
            'SELECT request_id FROM work_deliveries WHERE request_id = ? UNION SELECT request_id FROM work_sender_intents WHERE request_id = ?',
          )
          .get(intake.requestId, intake.requestId);
        if (legacy) throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
        const delivery = DeliveryResultSchema.parse({
          requestId: intake.requestId,
          threadRef: intake.threadRef,
          deliveryRevision: 0,
          status: 'unknown',
          reason: 'AWAITING_DISPATCH',
        });
        await assertWorkGuard(authority.assertAccess, scope);
        await this.database.db
          .prepare(
            'INSERT INTO work_delivery_observations (request_id, intake_json, actor, source, sender_json, observation_json) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            intake.requestId,
            workJson(intake),
            authority.actor,
            authority.source ?? (authority.sender ? 'voice' : 'workbench'),
            authority.sender ? workJson(authority.sender) : null,
            workJson(delivery),
          );
        if (authority.sender)
          await this.history.appendHandoff(this.database.db, authority.sender.authority, {
            text: intake.text,
            handoff: { version: 2, requestId: intake.requestId, threadRef: intake.threadRef, status: 'unknown' },
          });
        return { kind: 'accepted' as const, delivery };
      })
      .immediate();
  }
  async admittedRequest(requestId: string) {
    const row = await this.row(requestId);
    if (!row) throw new WorkDeliveryRejected('NOT_FOUND');
    return { intake: parseWorkIntake(JSON.parse(row.intake_json)), source: row.source };
  }
  async originalIntake(scope: ReceiverScope, guard: WorkGuard<ReceiverScope>) {
    const status = await this.statusForCaller(scope, guard);
    if (!status.found) return undefined;
    return this.admittedRequest(scope.requestId);
  }
  async readOriginalSender(requestId: string, actor: string, guard: WorkGuard<ReceiverScope>) {
    const row = await this.row(requestId);
    if (!row || row.actor !== actor || !row.sender_json) return undefined;
    const intake = parseWorkIntake(JSON.parse(row.intake_json));
    await assertWorkGuard(guard, { actor, requestId, threadRef: intake.threadRef });
    return { ...(JSON.parse(row.sender_json) as WorkSender), intake };
  }
  async readVoiceSender(source: VoiceChatRef, requestId: string, guard: WorkGuard<ReceiverScope>, origin?: SessionRef) {
    const row = await this.row(requestId);
    if (!row?.sender_json) return undefined;
    const sender = JSON.parse(row.sender_json) as WorkSender;
    if (
      workJson(sender.authority.session.voiceChatRef) !== workJson(source) ||
      (origin && workJson(sender.authority.session) !== workJson(origin))
    )
      return undefined;
    const intake = parseWorkIntake(JSON.parse(row.intake_json));
    await assertWorkGuard(guard, { actor: row.actor, requestId, threadRef: intake.threadRef });
    return row.actor;
  }
  async statusForCaller(scope: ReceiverScope, guard: WorkGuard<ReceiverScope>) {
    await assertWorkGuard(guard, scope);
    const row = await this.row(scope.requestId);
    await assertWorkGuard(guard, scope);
    if (!row) return { found: false as const, requestId: scope.requestId, threadRef: scope.threadRef };
    const delivery = DeliveryResultSchema.parse(JSON.parse(row.observation_json));
    if (row.actor !== scope.actor || workJson(delivery.threadRef) !== workJson(scope.threadRef))
      throw new WorkDeliveryRejected('NOT_FOUND');
    return { found: true as const, delivery };
  }
  async senderStatus(requestId: string, target: WorkIntakeEnvelope['threadRef']) {
    const row = await this.row(requestId);
    if (!row) throw new WorkDeliveryRejected('NOT_FOUND');
    const observation = DeliveryResultSchema.parse(JSON.parse(row.observation_json));
    if (workJson(observation.threadRef) !== workJson(target)) throw new WorkDeliveryRejected('NOT_FOUND');
    return observation;
  }
  async observeSender(input: DeliveryResult) {
    const observation = DeliveryResultSchema.parse(input);
    return this.database.db
      .transaction(async () => {
        const current = await this.senderStatus(observation.requestId, observation.threadRef);
        if (observation.deliveryRevision <= current.deliveryRevision) return current;
        await this.store(observation);
        return observation;
      })
      .immediate();
  }
  async advance(
    requestId: string,
    update:
      | { status: 'queued' | 'submitted' }
      | { status: 'unknown'; reason: 'AWAITING_DISPATCH' | 'REPLY_LOST' | 'INTERRUPTED' | 'OUTCOME_UNAVAILABLE' }
      | { status: 'failed'; reason: 'REJECTED' | 'TARGET_UNAVAILABLE' | 'CANCELLED_BEFORE_DELIVERY' },
  ) {
    return this.database.db
      .transaction(async () => {
        const row = await this.row(requestId);
        if (!row) throw new WorkDeliveryRejected('NOT_FOUND');
        const current = DeliveryResultSchema.parse(JSON.parse(row.observation_json));
        const next = DeliveryResultSchema.parse({
          requestId,
          threadRef: current.threadRef,
          deliveryRevision: current.deliveryRevision + 1,
          ...update,
        });
        await this.store(next);
        return next;
      })
      .immediate();
  }
  private async store(observation: DeliveryResult) {
    await this.database.db
      .prepare('UPDATE work_delivery_observations SET observation_json = ? WHERE request_id = ?')
      .run(workJson(observation), observation.requestId);
    const row = await this.row(observation.requestId);
    if (row?.sender_json) {
      const sender = JSON.parse(row.sender_json) as WorkSender;
      await this.history.observeHandoffStatus(
        this.database.db,
        sender.authority.session.voiceChatRef,
        observation.requestId,
        observation.status,
      );
    }
  }
  async recover(): Promise<void> {
    // A restart loses live handoff/queue knowledge. Never drain retained rows.
    const rows = (await this.database.db.prepare('SELECT * FROM work_delivery_observations').all()) as Row[];
    for (const row of rows) {
      const current = DeliveryResultSchema.parse(JSON.parse(row.observation_json));
      if (current.status === 'queued' || (current.status === 'unknown' && current.reason === 'AWAITING_DISPATCH'))
        await this.advance(row.request_id, { status: 'unknown', reason: 'INTERRUPTED' });
    }
  }
}
