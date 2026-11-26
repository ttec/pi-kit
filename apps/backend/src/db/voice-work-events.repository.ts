import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  redact,
  VoiceChatRefSchema,
  VoiceThreadRefSchema,
  WorkRequestIdSchema,
  type SessionRef,
  type VoiceChatRef,
} from '@pi-kit/protocol';
import { z } from 'zod';
import type { TrackedWorkQuestion, TrackedWorkResult, TrackedWorkRunRef } from '../agui/tracked-work-result';
import { DatabaseService } from './database.service';
import { RedactionService } from './redaction.service';
import { WorkDeliveriesRepository } from './work-deliveries.repository';
import { assertWorkGuard, workJson, type ReceiverScope, type WorkGuard } from './work-deliveries.schema';

export interface VoiceWorkEventAccess {
  source: VoiceChatRef;
  /** Omit only for an explicitly resumed thread under its newly checked owner. */
  origin?: SessionRef;
  /** Global source/session authority. Failure is fatal even for an empty inbox. */
  assertCurrent(): void | Promise<void>;
  /** False only when the exact target is known to be retired or inaccessible. */
  canReadTarget(threadRef: TrackedWorkRunRef['threadRef']): boolean | Promise<boolean>;
  /** Must affirm current voice ownership and access to the exact work target. */
  assertAccess: WorkGuard<ReceiverScope>;
}

export interface VoiceWorkEventDecision {
  relevance: 'quiet' | 'important';
  speech?: string;
}

export interface VoiceWorkEvent {
  eventId: string;
  sequence: number;
  result: TrackedWorkResult;
  questions: { questionId: string; interruptId: string }[];
  accepted: boolean;
  presented: boolean;
  decision?: VoiceWorkEventDecision;
}

interface EventRow {
  event_id: string;
  sequence: number;
  result_json: string;
  questions_json: string;
  accepted_at?: number | null;
  presented_at?: number | null;
  decision_json?: string | null;
}

const question = z.object({
  interruptId: z.string().min(1).max(128),
  text: z.string(),
  answer: z.discriminatedUnion('type', [
    z.object({ type: z.literal('text') }),
    z.object({ type: z.literal('select'), options: z.array(z.string().min(1).max(120)).min(1).max(12) }),
  ]),
});
const identity = {
  requestId: WorkRequestIdSchema,
  runId: z.string().min(1).max(128),
  threadRef: VoiceThreadRefSchema,
};
const resultSchema = z.discriminatedUnion('status', [
  z.object({ ...identity, status: z.literal('completed'), summary: z.string() }),
  z.object({ ...identity, status: z.literal('failed'), summary: z.string() }),
  z.object({ ...identity, status: z.literal('inputNeeded'), questions: z.array(question).max(4) }),
]);
const retentionMs = 7 * 24 * 60 * 60 * 1000;
const maxEvents = 2048;
const maxEventsPerRequest = 64;
const maxEventBytes = 32 * 1024;

/** A bounded journal of real runner outcomes. Reads always recheck durable sender authority. */
@Injectable()
export class VoiceWorkEventsRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly deliveries: WorkDeliveriesRepository,
    private readonly redaction: RedactionService,
  ) {}

  /** Commit before notifying subscribers, including when no voice runtime is active. */
  async append(input: TrackedWorkResult): Promise<VoiceWorkEvent> {
    const parsed = resultSchema.parse(input);
    const key = workJson([
      parsed.requestId,
      parsed.runId,
      parsed.threadRef,
      parsed.status,
      parsed.status === 'inputNeeded' ? parsed.questions.map(({ interruptId }) => interruptId).sort() : [],
    ]);
    return await this.database.durable(
      async () =>
        await this.database.db
          .transaction(async () => {
            await this.prune();
            const existing = (await this.database.db
              .prepare('SELECT * FROM voice_work_events WHERE identity_json = ?')
              .get(key)) as EventRow | undefined;
            if (existing) return this.view(existing);
            const result = this.safeResult(parsed);
            const resultJson = workJson(result);
            if (Buffer.byteLength(resultJson, 'utf8') > maxEventBytes)
              throw new Error('Work event exceeds its byte limit.');
            const questions =
              result.status === 'inputNeeded'
                ? result.questions.map(({ interruptId }) => ({ questionId: randomUUID(), interruptId }))
                : [];
            // Deterministic even when an old event has expired from retention.
            const hash = createHash('sha256').update(key).digest();
            hash[6] = (hash[6] & 15) | 80;
            hash[8] = (hash[8] & 63) | 128;
            const hex = hash.subarray(0, 16).toString('hex');
            const eventId = [
              hex.slice(0, 8),
              hex.slice(8, 12),
              hex.slice(12, 16),
              hex.slice(16, 20),
              hex.slice(20),
            ].join('-');
            await this.database.db
              .prepare(
                'INSERT INTO voice_work_events(event_id, request_id, run_id, identity_json, result_json, questions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
              )
              .run(eventId, result.requestId, result.runId, key, resultJson, workJson(questions), Date.now());
            await this.prune();
            return this.view(
              (await this.database.db
                .prepare('SELECT * FROM voice_work_events WHERE event_id = ?')
                .get(eventId)) as EventRow,
            );
          })
          .immediate(),
    );
  }

  /** Unpresented events are oldest first, including already interpreted events. */
  async list(
    access: VoiceWorkEventAccess,
    options: { afterSequence?: number; pendingOnly?: boolean; limit?: number } = {},
  ): Promise<VoiceWorkEvent[]> {
    await this.assertCurrent(access);
    const source = workJson(VoiceChatRefSchema.parse(access.source));
    const after = z
      .number()
      .int()
      .nonnegative()
      .safe()
      .parse(options.afterSequence ?? 0);
    const limit = z
      .number()
      .int()
      .min(1)
      .max(64)
      .parse(options.limit ?? 20);
    const rows = (await this.database.db
      .prepare(
        `SELECT e.*, r.accepted_at, r.decision_json, r.presented_at FROM voice_work_events e
         JOIN work_delivery_observations s ON s.request_id = e.request_id
         LEFT JOIN voice_work_event_receipts r ON r.event_id = e.event_id AND r.source_json = ?
         WHERE json_extract(s.sender_json, '$.authority.session.voiceChatRef') = ? AND e.sequence > ? AND e.created_at >= ?
         ${options.pendingOnly ? 'AND r.presented_at IS NULL' : ''}
         ORDER BY e.sequence ${options.pendingOnly ? 'ASC' : 'DESC'} LIMIT ?`,
      )
      .all(source, source, after, Date.now() - retentionMs, maxEvents)) as EventRow[];
    const events: VoiceWorkEvent[] = [];
    for (const row of rows) {
      if (!(await this.authorized(access, row))) continue;
      events.push(this.view(row));
      if (events.length === limit) break;
    }
    return events;
  }

  /** Acceptance means retained by the profile, never proof that audio was heard. */
  async accept(access: VoiceWorkEventAccess, eventId: string): Promise<boolean> {
    return await this.mark(access, eventId, { acceptedAt: Date.now() });
  }

  /** Provider context/audio submission accepted. This never proves that audio was heard. */
  async presented(access: VoiceWorkEventAccess, eventId: string): Promise<boolean> {
    return await this.mark(access, eventId, { presentedAt: Date.now() });
  }

  async decide(access: VoiceWorkEventAccess, eventId: string, decision: VoiceWorkEventDecision): Promise<boolean> {
    const parsed = z
      .object({
        relevance: z.enum(['quiet', 'important']),
        speech: z.string().max(1000).optional(),
      })
      .strict()
      .parse(decision);
    return await this.mark(access, eventId, {
      decision: { ...parsed, ...(parsed.speech ? { speech: this.text(parsed.speech, 1000) } : {}) },
    });
  }

  /** This mapping only identifies the question. Resume must still check the currently pending dialog. */
  async question(
    access: VoiceWorkEventAccess,
    questionId: string,
  ): Promise<(TrackedWorkRunRef & TrackedWorkQuestion) | undefined> {
    await this.assertCurrent(access);
    z.uuid().parse(questionId);
    const source = workJson(VoiceChatRefSchema.parse(access.source));
    const row = (await this.database.db
      .prepare(
        `SELECT e.* FROM voice_work_events e JOIN work_delivery_observations s ON s.request_id = e.request_id
         WHERE json_extract(s.sender_json, '$.authority.session.voiceChatRef') = ? AND e.created_at >= ? AND EXISTS (
           SELECT 1 FROM json_each(e.questions_json) q WHERE json_extract(q.value, '$.questionId') = ?
         ) LIMIT 1`,
      )
      .get(source, Date.now() - retentionMs, questionId)) as EventRow | undefined;
    if (!row || !(await this.authorized(access, row))) return undefined;
    const event = this.view(row);
    const mapping = event.questions.find((item) => item.questionId === questionId);
    if (!mapping || event.result.status !== 'inputNeeded') return undefined;
    const question = event.result.questions.find((item) => item.interruptId === mapping.interruptId);
    if (question)
      return {
        requestId: event.result.requestId,
        runId: event.result.runId,
        threadRef: event.result.threadRef,
        ...question,
      };
    return undefined;
  }

  /** The thirteenth active question lets the host reject an incomplete twelve-question view. */
  async activeQuestions(
    access: VoiceWorkEventAccess,
    isPending: (ref: TrackedWorkRunRef, interruptId: string) => boolean,
    limit = 13,
  ): Promise<(TrackedWorkRunRef & TrackedWorkQuestion & { questionId: string })[]> {
    await this.assertCurrent(access);
    z.number().int().min(1).max(13).parse(limit);
    const source = workJson(VoiceChatRefSchema.parse(access.source));
    const rows = (await this.database.db
      .prepare(
        `SELECT e.* FROM voice_work_events e JOIN work_delivery_observations s ON s.request_id = e.request_id
       WHERE json_extract(s.sender_json, '$.authority.session.voiceChatRef') = ? AND e.created_at >= ?
         AND json_extract(e.result_json, '$.status') = 'inputNeeded'
       ORDER BY e.sequence ASC LIMIT ?`,
      )
      .all(source, Date.now() - retentionMs, maxEvents)) as EventRow[];
    const candidates: (TrackedWorkRunRef & TrackedWorkQuestion & { questionId: string })[] = [];
    for (const row of rows) {
      const result = resultSchema.parse(JSON.parse(row.result_json));
      if (result.status !== 'inputNeeded') continue;
      const ref = { requestId: result.requestId, runId: result.runId, threadRef: result.threadRef };
      const pending = new Set(
        result.questions
          .filter(({ interruptId }) => {
            const active = isPending(structuredClone(ref), interruptId);
            if (active !== true && active !== false) throw new Error('Work question liveness is unknown.');
            return active;
          })
          .map(({ interruptId }) => interruptId),
      );
      if (!pending.size || !(await this.targetReadable(access, result))) continue;
      // Missing sender proof must not make an otherwise active question vanish
      // and make an ambiguous user answer appear unique.
      if (!(await this.authorized(access, row))) throw new Error('Work question authority is unavailable.');
      const event = this.view(row);
      if (event.result.status !== 'inputNeeded') continue;
      if ([...pending].some((interruptId) => !event.questions.some((item) => item.interruptId === interruptId))) {
        throw new Error('An active work question cannot be represented safely.');
      }
      for (const question of event.result.questions) {
        if (!pending.has(question.interruptId)) continue;
        const mapping = event.questions.find(({ interruptId }) => interruptId === question.interruptId);
        if (!mapping) continue;
        candidates.push({ ...ref, ...question, questionId: mapping.questionId });
        if (candidates.length === limit) return candidates;
      }
    }
    return candidates;
  }

  private async mark(
    access: VoiceWorkEventAccess,
    eventId: string,
    update: { acceptedAt?: number; presentedAt?: number; decision?: VoiceWorkEventDecision },
  ): Promise<boolean> {
    return this.database.durable(() =>
      this.database.db
        .transaction(async () => {
          await this.assertCurrent(access);
          z.uuid().parse(eventId);
          const source = workJson(VoiceChatRefSchema.parse(access.source));
          const row = (await this.database.db
            .prepare('SELECT * FROM voice_work_events WHERE event_id = ? AND created_at >= ?')
            .get(eventId, Date.now() - retentionMs)) as EventRow | undefined;
          if (!row) return false;
          let consistent = true;
          const authorized = await this.authorized(access, row, async () => {
            const previous = (await this.database.db
              .prepare('SELECT decision_json FROM voice_work_event_receipts WHERE event_id = ? AND source_json = ?')
              .get(eventId, source)) as { decision_json: string | null } | undefined;
            if (update.presentedAt !== undefined && !previous?.decision_json) {
              consistent = false;
              return;
            }
            if (update.decision && previous?.decision_json && previous.decision_json !== workJson(update.decision)) {
              consistent = false;
              return;
            }
            await this.database.db
              .prepare(
                `INSERT INTO voice_work_event_receipts(event_id, source_json, accepted_at, decision_json, presented_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(event_id, source_json) DO UPDATE SET
           accepted_at = COALESCE(voice_work_event_receipts.accepted_at, excluded.accepted_at),
           decision_json = COALESCE(voice_work_event_receipts.decision_json, excluded.decision_json),
           presented_at = COALESCE(voice_work_event_receipts.presented_at, excluded.presented_at)`,
              )
              .run(
                eventId,
                source,
                update.acceptedAt ?? null,
                update.decision ? workJson(update.decision) : null,
                update.presentedAt ?? null,
              );
          });
          return authorized && consistent;
        })
        .immediate(),
    );
  }

  private async authorized(
    access: VoiceWorkEventAccess,
    row: EventRow,
    consume?: () => void | Promise<void>,
  ): Promise<boolean> {
    await this.assertCurrent(access);
    const result = JSON.parse(row.result_json) as TrackedWorkResult;
    if (!(await this.targetReadable(access, result))) return false;
    return !!(await this.deliveries.readVoiceSender(
      access.source,
      result.requestId,
      async (scope) => {
        await access.assertCurrent();
        if (workJson(scope.threadRef) !== workJson(result.threadRef)) throw new Error('Work target changed.');
        await assertWorkGuard(access.assertAccess, scope);
        await access.assertCurrent();
        await consume?.();
        return true as const;
      },
      access.origin,
    ));
  }

  private async targetReadable(access: VoiceWorkEventAccess, result: TrackedWorkRunRef): Promise<boolean> {
    const eligible = await access.canReadTarget(structuredClone(result.threadRef));
    if (eligible === false) return false;
    if (eligible !== true) throw new Error('Work target eligibility is unknown.');
    return true;
  }

  private async assertCurrent(access: VoiceWorkEventAccess): Promise<void> {
    await access.assertCurrent();
  }

  private view(row: EventRow): VoiceWorkEvent {
    const stored = resultSchema.parse(JSON.parse(row.result_json));
    const result = this.safeResult(stored);
    const questions = JSON.parse(row.questions_json) as VoiceWorkEvent['questions'];
    const valid = new Set(
      result.status === 'inputNeeded' ? result.questions.map(({ interruptId }) => interruptId) : [],
    );
    const decision = row.decision_json ? (JSON.parse(row.decision_json) as VoiceWorkEventDecision) : undefined;
    return {
      eventId: row.event_id,
      sequence: row.sequence,
      result,
      questions: questions.filter(({ interruptId }) => valid.has(interruptId)),
      accepted: row.accepted_at !== undefined && row.accepted_at !== null,
      presented: row.presented_at !== undefined && row.presented_at !== null,
      ...(decision
        ? { decision: { ...decision, ...(decision.speech ? { speech: this.text(decision.speech, 1000) } : {}) } }
        : {}),
    };
  }

  private safeResult(result: TrackedWorkResult): TrackedWorkResult {
    if (result.status !== 'inputNeeded') return { ...result, summary: this.text(result.summary, 500) };
    return {
      ...result,
      questions: result.questions
        .filter(
          (question) =>
            question.answer.type === 'text' ||
            question.answer.options.every((option) => this.text(option, 120) === option),
        )
        .map((question) => ({ ...question, text: this.text(question.text, 500) })),
    };
  }

  private text(value: string, length: number): string {
    return redact(value, this.redaction.extraPatterns()).slice(0, length);
  }

  private async prune(): Promise<void> {
    await this.database.db.prepare('DELETE FROM voice_work_events WHERE created_at < ?').run(Date.now() - retentionMs);
    await this.database.db.exec(
      `DELETE FROM voice_work_events WHERE sequence NOT IN
       (SELECT sequence FROM voice_work_events ORDER BY sequence DESC LIMIT ${maxEvents});
       DELETE FROM voice_work_events WHERE sequence IN (
         SELECT sequence FROM (
           SELECT sequence, ROW_NUMBER() OVER (PARTITION BY request_id ORDER BY sequence DESC) AS position FROM voice_work_events
         ) WHERE position > ${maxEventsPerRequest}
       );
       DELETE FROM voice_work_event_receipts WHERE event_id NOT IN (SELECT event_id FROM voice_work_events)`,
    );
  }
}
