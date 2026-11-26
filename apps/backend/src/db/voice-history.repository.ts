import { Injectable } from '@nestjs/common';
import {
  HistoryItemSchema,
  HistoryHandoffV2Schema,
  VoiceChatRefSchema,
  VoiceTranscriptUpdateSchema,
  VoiceSubmitTextParamsSchema,
  type HistoryItem,
  type SessionRef,
  type VoiceChatRef,
  type VoicePluginSessionEvent,
} from '@pi-kit/protocol';
import type { AsyncSqlite } from './async-sqlite';
import { z } from 'zod';
import { DatabaseService } from './database.service';
import {
  canonicalVoiceJson,
  completeVoiceEvent,
  sameVoiceSession,
  VoiceRecordConflict,
} from './voice-conversation-records';
import type { VoicePluginAuthority } from './voice-session.repository';
import { nextVoiceCounter, sessionRecordSchema } from './voice-session.schema';
import { VoiceSessionWriteGuard, VoiceWriteRejected } from './voice-session-write-guard';

export interface VoiceHistoryEntry {
  id: string;
  historySeq: number;
  state: 'reserved' | 'final' | 'discarded';
  revision: number;
  item?: HistoryItem;
}
interface HistoryRow {
  history_seq: number;
  message_id: string;
  state: VoiceHistoryEntry['state'];
  row_revision: number;
  item_json: string | null;
}
interface UtteranceRow {
  history_seq: number;
  role: string;
  input_id: string | null;
  partial_revision: number;
  final_json: string | null;
}
const handoffSchema = z.strictObject({
  text: HistoryItemSchema.shape.text,
  handoff: HistoryHandoffV2Schema,
});

/** Owns reserved ordering and the safe presentation rows, never operational work payloads. */
@Injectable()
export class VoiceHistoryRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly guard: VoiceSessionWriteGuard,
  ) {}

  async transcript(authority: VoicePluginAuthority, input: unknown, event?: VoicePluginSessionEvent) {
    const update = VoiceTranscriptUpdateSchema.parse(input);
    return await this.database.durable(
      async () =>
        await this.database.db
          .transaction(async () => {
            const connection = this.database.db;
            const {
              sessionId,
              voiceChatRef: { voiceChatId },
            } = authority.session;
            const binding = {
              surfaceId: authority.surfaceId,
              request: {
                category: 'finalTranscript' as const,
                session: authority.session,
                pluginId: authority.pluginId,
                fixedConfigHash: authority.fixedConfigHash,
                utteranceId: update.utteranceId,
              },
            };
            let prior = (await connection
              .prepare('SELECT * FROM voice_utterances WHERE session_id = ? AND utterance_id = ?')
              .get(sessionId, update.utteranceId)) as UtteranceRow | undefined;
            if (!prior) {
              await this.guard.admit(connection, binding);
              const echo =
                update.role === 'user' && update.inputId
                  ? ((await connection
                      .prepare('SELECT history_seq FROM voice_inputs WHERE chat_id = ? AND input_id = ?')
                      .get(voiceChatId, update.inputId)) as { history_seq: number } | undefined)
                  : undefined;
              if (update.role === 'user' && update.inputId && !echo) throw new VoiceRecordConflict('INPUT_NOT_FOUND');
              await this.guard.assertAllowed(connection, binding);
              const seq = echo?.history_seq ?? (await this.reserve(connection, authority.session)).historySeq;
              await this.guard.assertAllowed(connection, binding);
              await connection
                .prepare('INSERT INTO voice_utterances VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
                .run(
                  sessionId,
                  update.utteranceId,
                  voiceChatId,
                  seq,
                  update.role,
                  update.role === 'user' ? (update.inputId ?? null) : null,
                  update.revision,
                );
              prior = {
                history_seq: seq,
                role: update.role,
                input_id: update.role === 'user' ? (update.inputId ?? null) : null,
                partial_revision: update.revision,
                final_json: null,
              };
            }
            const allowed = await this.guard.assertAllowed(connection, binding);
            if (update.phase === 'partial' && allowed.state !== 'connected') throw new VoiceWriteRejected('inactive');
            if (
              prior.role !== update.role ||
              prior.input_id !== (update.role === 'user' ? (update.inputId ?? null) : null)
            )
              throw new VoiceRecordConflict('ID_CONFLICT');
            const row = await this.row(connection, voiceChatId, prior.history_seq);
            if (prior.final_json) {
              if (update.phase === 'partial') throw new VoiceRecordConflict('ID_CONFLICT');
              if (update.phase === 'final' && prior.final_json !== canonicalVoiceJson(update))
                throw new VoiceRecordConflict('ID_CONFLICT');
            } else if (update.phase === 'final') {
              if (update.revision < prior.partial_revision || row.state === 'discarded')
                throw new VoiceRecordConflict('ID_CONFLICT');
              if (!prior.input_id) {
                const item = HistoryItemSchema.parse({
                  id: row.message_id,
                  sourceEntryId: row.message_id,
                  type: 'message',
                  role: update.role,
                  text: update.text,
                  timestamp: new Date(this.guard.now()).toISOString(),
                });
                await this.guard.assertAllowed(connection, binding);
                await connection
                  .prepare(
                    "UPDATE voice_history SET state = 'final', item_json = ?, row_revision = ? WHERE chat_id = ? AND history_seq = ?",
                  )
                  .run(JSON.stringify(item), nextVoiceCounter(row.row_revision), voiceChatId, prior.history_seq);
              }
              await this.guard.assertAllowed(connection, binding);
              await connection
                .prepare('UPDATE voice_utterances SET final_json = ? WHERE session_id = ? AND utterance_id = ?')
                .run(canonicalVoiceJson(update), sessionId, update.utteranceId);
            } else if (update.revision > prior.partial_revision) {
              if ((await this.guard.assertAllowed(connection, binding)).state !== 'connected')
                throw new VoiceWriteRejected('inactive');
              await connection
                .prepare('UPDATE voice_utterances SET partial_revision = ? WHERE session_id = ? AND utterance_id = ?')
                .run(update.revision, sessionId, update.utteranceId);
            }
            if (event) {
              await this.guard.assertAllowed(connection, binding);
              await completeVoiceEvent(connection, authority.session, event, 'transcriptUpdated', update);
            }
            const revision = prior.final_json
              ? VoiceTranscriptUpdateSchema.parse(JSON.parse(prior.final_json)).revision
              : Math.max(update.revision, prior.partial_revision);
            return {
              utteranceId: update.utteranceId,
              revision,
              messageId: row.message_id,
              historySeq: prior.history_seq,
              ...(event ? { freshFinal: update.phase === 'final' && prior.final_json === null } : {}),
            };
          })
          .immediate(),
    );
  }

  /** Db-owned method for the atomic input transaction; this lower-level entry also enforces input authority. */
  async appendInput(connection: AsyncSqlite, authority: VoicePluginAuthority, text: string) {
    this.guard.assertConnection(connection);
    VoiceSubmitTextParamsSchema.shape.text.parse(text);
    const { session } = authority;
    await this.guard.assertAllowed(connection, {
      surfaceId: authority.surfaceId,
      request: { category: 'newInput', session, surfaceId: authority.surfaceId },
    });
    const receipt = await this.reserve(connection, session);
    const item = HistoryItemSchema.parse({
      id: receipt.messageId,
      sourceEntryId: receipt.messageId,
      type: 'message',
      role: 'user',
      text,
      timestamp: new Date(this.guard.now()).toISOString(),
    });
    await connection
      .prepare("UPDATE voice_history SET state = 'final', item_json = ? WHERE chat_id = ? AND history_seq = ?")
      .run(JSON.stringify(item), session.voiceChatRef.voiceChatId, receipt.historySeq);
    return receipt;
  }

  async positions(connection: AsyncSqlite, session: SessionRef) {
    this.guard.assertConnection(connection);
    const chatId = session.voiceChatRef.voiceChatId;
    const head = await this.reservedHead(connection, chatId);
    const firstOpen = (await connection
      .prepare("SELECT MIN(history_seq) AS n FROM voice_history WHERE chat_id = ? AND state = 'reserved'")
      .get(chatId)) as { n: number | null };
    return { closedThroughSeq: firstOpen.n === null ? head : firstOpen.n - 1, reservedThroughSeq: head };
  }

  /** Local-owner metadata only; transcript content remains on the budgeted history path. */
  async head(input: VoiceChatRef): Promise<number> {
    const ref = VoiceChatRefSchema.parse(input);
    await this.assertLocalChat(ref);
    return await this.reservedHead(this.database.db, ref.voiceChatId);
  }

  async resumeAnchor(input: VoiceChatRef) {
    const ref = VoiceChatRefSchema.parse(input);
    await this.assertLocalChat(ref);
    return (await this.database.db
      .prepare(
        'SELECT COALESCE(MAX(history_seq), 0) AS head, CAST(COALESCE(SUM(row_revision), 0) AS TEXT) AS revision FROM voice_history WHERE chat_id = ?',
      )
      .get(ref.voiceChatId)) as { head: number; revision: string };
  }

  private async reservedHead(connection: AsyncSqlite, chatId: string): Promise<number> {
    return (
      (await connection
        .prepare('SELECT COALESCE(MAX(history_seq), 0) AS n FROM voice_history WHERE chat_id = ?')
        .get(chatId)) as { n: number }
    ).n;
  }

  async read(input: VoiceChatRef, check: (entries: number, bytes: number) => void = () => undefined) {
    const ref = VoiceChatRefSchema.parse(input);
    await this.assertLocalChat(ref);
    const entries: VoiceHistoryEntry[] = [];
    let bytes = 0;
    for (const row of await this.database.db
      .prepare(
        'SELECT history_seq, message_id, state, row_revision, item_json FROM voice_history WHERE chat_id = ? ORDER BY history_seq',
      )
      .all<HistoryRow>(ref.voiceChatId)) {
      bytes += Buffer.byteLength(row.item_json ?? '');
      check(entries.length + 1, bytes);
      entries.push({
        id: row.message_id,
        historySeq: row.history_seq,
        state: row.state,
        revision: row.row_revision,
        ...(row.item_json ? { item: HistoryItemSchema.parse(JSON.parse(row.item_json)) } : {}),
      });
    }
    return { entries };
  }

  /** Trusted recovery hook, called after T12 terminal closure. Does not complete events or change its outcome. */
  async discardClosedReservations(session: SessionRef): Promise<number> {
    return await this.database.durable(
      async () =>
        await this.database.db
          .transaction(async () => {
            const raw = (await this.database.db
              .prepare('SELECT record_json FROM voice_sessions WHERE session_id = ?')
              .get(session.sessionId)) as { record_json: string } | undefined;
            const record = raw && sessionRecordSchema.parse(JSON.parse(raw.record_json));
            if (
              !record ||
              !sameVoiceSession(record.status.session, session) ||
              !['ended', 'failed'].includes(record.status.state)
            )
              throw new VoiceWriteRejected('inactive');
            return (
              await this.database.db
                .prepare(
                  "UPDATE voice_history SET state = 'discarded', row_revision = row_revision + 1 WHERE session_id = ? AND state = 'reserved'",
                )
                .run(session.sessionId)
            ).changes;
          })
          .immediate(),
    );
  }

  /** Startup sweep after T12 recover(), including terminal sessions no longer held by the current owner. */
  async discardTerminalReservations(): Promise<number> {
    return await this.database.durable(
      async () =>
        await this.database.db
          .transaction(
            async () =>
              (
                await this.database.db
                  .prepare(
                    `UPDATE voice_history
        SET state = 'discarded', row_revision = row_revision + 1
        WHERE state = 'reserved' AND session_id IN (
          SELECT session_id FROM voice_sessions WHERE json_extract(record_json, '$.status.state') IN ('ended', 'failed')
        )`,
                  )
                  .run()
              ).changes,
          )
          .immediate(),
    );
  }

  async handoffs(ref: VoiceChatRef) {
    await this.assertLocalChat(ref);
    const rows = await this.database.db
      .prepare(
        `SELECT v.item_json FROM voice_handoff_history h
         JOIN voice_history v ON v.chat_id = h.chat_id AND v.history_seq = h.history_seq
         WHERE h.chat_id = ? AND v.state = 'final' ORDER BY h.history_seq DESC`,
      )
      .all<{ item_json: string }>(ref.voiceChatId);
    return Array.from(rows, ({ item_json }) => HistoryItemSchema.parse(JSON.parse(item_json)));
  }

  async captionPresentation(ref: VoiceChatRef, messageIds: readonly string[]) {
    await this.assertLocalChat(ref);
    if (!messageIds.length) return [];
    const placeholders = messageIds.map(() => '?').join(',');
    return await this.database.db
      .prepare(
        `
      SELECT h.message_id AS messageId, h.session_id AS sessionId,
             json_extract(u.final_json, '$.presentation.blockOrder') AS blockOrder,
             json_extract(u.final_json, '$.presentation.fragmentOrder') AS fragmentOrder
      FROM voice_history h JOIN voice_utterances u
        ON u.chat_id = h.chat_id AND u.history_seq = h.history_seq AND u.session_id = h.session_id
      WHERE h.chat_id = ? AND h.state = 'final' AND h.message_id IN (${placeholders})
        AND u.input_id IS NULL AND json_type(u.final_json, '$.presentation') = 'object'
    `,
      )
      .all(ref.voiceChatId, ...messageIds);
  }

  async hasHandoff(ref: VoiceChatRef, requestId: string): Promise<boolean> {
    await this.assertLocalChat(ref);
    return Boolean(
      await this.database.db
        .prepare('SELECT 1 FROM voice_handoff_history WHERE chat_id = ? AND request_id = ?')
        .get(ref.voiceChatId, requestId),
    );
  }

  /** T17 calls on its intake transaction. Safe presentation only; operational payload remains in its ledger. */
  async appendHandoff(connection: AsyncSqlite, authority: VoicePluginAuthority, input: unknown) {
    const accepted = handoffSchema.parse(input);
    const { voiceChatId } = authority.session.voiceChatRef;
    this.guard.assertConnection(connection);
    const prior = (await connection
      .prepare('SELECT history_seq, accepted_json FROM voice_handoff_history WHERE chat_id = ? AND request_id = ?')
      .get(voiceChatId, accepted.handoff.requestId)) as { history_seq: number; accepted_json: string } | undefined;
    const binding = {
      surfaceId: authority.surfaceId,
      request: {
        category: 'newWork' as const,
        session: authority.session,
        pluginId: authority.pluginId,
        fixedConfigHash: authority.fixedConfigHash,
      },
    };
    await this.guard.assertAllowed(connection, binding);
    if (prior) {
      if (prior.accepted_json !== canonicalVoiceJson(accepted)) throw new VoiceRecordConflict('ID_CONFLICT');
      const row = await this.row(connection, voiceChatId, prior.history_seq);
      return { messageId: row.message_id, historySeq: row.history_seq };
    }
    const receipt = await this.reserve(connection, authority.session);
    const item = HistoryItemSchema.parse({
      id: receipt.messageId,
      sourceEntryId: receipt.messageId,
      type: 'handoff',
      role: 'system',
      ...accepted,
      timestamp: new Date(this.guard.now()).toISOString(),
    });
    await this.guard.assertAllowed(connection, binding);
    await connection
      .prepare("UPDATE voice_history SET state = 'final', item_json = ? WHERE chat_id = ? AND history_seq = ?")
      .run(JSON.stringify(item), voiceChatId, receipt.historySeq);
    await this.guard.assertAllowed(connection, binding);
    await connection
      .prepare('INSERT INTO voice_handoff_history VALUES (?, ?, ?, ?, 0)')
      .run(voiceChatId, accepted.handoff.requestId, receipt.historySeq, canonicalVoiceJson(accepted));
    return receipt;
  }

  /** Records an ordinary Work target selection in the saved Voice conversation. */
  async appendWorkTargetChange(
    connection: AsyncSqlite,
    authority: VoicePluginAuthority,
    change: NonNullable<HistoryItem['workTargetChange']>,
  ): Promise<void> {
    this.guard.assertConnection(connection);
    const { session, surfaceId, pluginId, fixedConfigHash } = authority;
    await this.guard.assertAllowed(connection, {
      request: { category: 'newWork', session, pluginId, fixedConfigHash },
      surfaceId,
    });
    const receipt = await this.reserve(connection, session);
    const item = HistoryItemSchema.parse({
      id: receipt.messageId,
      sourceEntryId: receipt.messageId,
      type: 'visible_note',
      role: 'system',
      text: change.previous
        ? `Work target changed from ${change.previous} to ${change.next}.`
        : `Work target set to ${change.next}.`,
      workTargetChange: change,
      timestamp: new Date(this.guard.now()).toISOString(),
    });
    await connection
      .prepare("UPDATE voice_history SET state = 'final', item_json = ? WHERE chat_id = ? AND history_seq = ?")
      .run(JSON.stringify(item), session.voiceChatRef.voiceChatId, receipt.historySeq);
  }

  /** Applies a newer delivery observation to the same saved-chat note, even after Voice ends. */
  async observeHandoffStatus(connection: AsyncSqlite, ref: VoiceChatRef, requestId: string, status: unknown) {
    this.guard.assertConnection(connection);
    const row = (await connection
      .prepare('SELECT status_revision FROM voice_handoff_history WHERE chat_id = ? AND request_id = ?')
      .get(ref.voiceChatId, requestId)) as { status_revision: number } | undefined;
    if (!row) throw new VoiceRecordConflict('INPUT_NOT_FOUND');
    return this.updateHandoffStatus(connection, ref, requestId, row.status_revision, status);
  }

  async updateHandoffStatus(
    connection: AsyncSqlite,
    ref: VoiceChatRef,
    requestId: string,
    expectedRevision: number,
    status: unknown,
  ): Promise<number> {
    this.guard.assertConnection(connection);
    await this.assertLocalChat(ref);
    const value = handoffSchema.shape.handoff.shape.status.parse(status);
    const row = (await connection
      .prepare('SELECT history_seq, status_revision FROM voice_handoff_history WHERE chat_id = ? AND request_id = ?')
      .get(ref.voiceChatId, requestId)) as { history_seq: number; status_revision: number } | undefined;
    if (!row) throw new VoiceRecordConflict('INPUT_NOT_FOUND');
    if (row.status_revision !== expectedRevision)
      throw new VoiceRecordConflict('REVISION_CONFLICT', row.status_revision);
    const history = await this.row(connection, ref.voiceChatId, row.history_seq);
    if (!history.item_json) throw new Error('Missing handoff presentation.');
    const item = HistoryItemSchema.parse(JSON.parse(history.item_json));
    if (!item.handoff) throw new Error('Missing handoff presentation.');
    if (!('version' in item.handoff)) throw new VoiceRecordConflict('ID_CONFLICT');
    if (item.handoff.status === value) return row.status_revision;
    const next = nextVoiceCounter(row.status_revision);
    item.handoff.status = value;
    await connection
      .prepare('UPDATE voice_history SET item_json = ?, row_revision = ? WHERE chat_id = ? AND history_seq = ?')
      .run(JSON.stringify(item), nextVoiceCounter(history.row_revision), ref.voiceChatId, row.history_seq);
    await connection
      .prepare('UPDATE voice_handoff_history SET status_revision = ? WHERE chat_id = ? AND request_id = ?')
      .run(next, ref.voiceChatId, requestId);
    return next;
  }

  private async reserve(connection: AsyncSqlite, session: SessionRef) {
    this.guard.assertConnection(connection);
    const historySeq = nextVoiceCounter((await this.positions(connection, session)).reservedThroughSeq);
    const messageId = `voice:${historySeq}`;
    // The globally unique storage identity includes the chat; public IDs are stable within the chat source.
    const storageId = `${session.voiceChatRef.voiceChatId}:${messageId}`;
    await connection
      .prepare("INSERT INTO voice_history VALUES (?, ?, ?, ?, 'reserved', 0, NULL)")
      .run(session.voiceChatRef.voiceChatId, historySeq, storageId, session.sessionId);
    return { historySeq, messageId: storageId };
  }

  private async row(connection: AsyncSqlite, chatId: string, seq: number): Promise<HistoryRow> {
    const row = (await connection
      .prepare('SELECT * FROM voice_history WHERE chat_id = ? AND history_seq = ?')
      .get(chatId, seq)) as HistoryRow | undefined;
    if (!row) throw new Error('Missing reserved history position.');
    return row;
  }

  private async assertLocalChat(ref: VoiceChatRef): Promise<void> {
    if (
      !(await this.database.db
        .prepare(
          'SELECT 1 FROM voice_chats c, instance_identity i WHERE c.id = ? AND i.singleton = 1 AND i.instance_id = ?',
        )
        .get(ref.voiceChatId, ref.instanceId))
    )
      throw new VoiceWriteRejected('stale');
  }
}
