import { Injectable } from '@nestjs/common';
import {
  VoiceCheckpointSchema,
  VoicePluginSessionEventSchema,
  type SessionRef,
  type VoicePluginSessionEvent,
} from '@pi-kit/protocol';
import type { AsyncSqlite } from './async-sqlite';
import { DatabaseService } from './database.service';
import {
  completeVoiceEvent,
  eventFingerprint,
  sameVoiceSession,
  VoiceRecordConflict,
} from './voice-conversation-records';
import { VoiceHistoryRepository } from './voice-history.repository';
import { VoiceSessionReceiptReader, type VoiceFinishClaim } from './voice-session-receipts';
import type { VoicePluginAuthority } from './voice-session.repository';
import { sessionRecordSchema } from './voice-session.schema';
import { VoiceSessionWriteGuard, VoiceWriteRejected } from './voice-session-write-guard';

/** Server-observed events are evidence of received work, not of successful processing. */
@Injectable()
export class VoiceConversationReceiptRepository extends VoiceSessionReceiptReader {
  constructor(
    private readonly database: DatabaseService,
    private readonly guard: VoiceSessionWriteGuard,
    private readonly history: VoiceHistoryRepository,
  ) {
    super();
  }

  /** Trusted ingress port: call before processing, so failures retain the received tail. No raw payload is retained. */
  async observe(authority: VoicePluginAuthority, input: unknown): Promise<void> {
    const event = VoicePluginSessionEventSchema.parse(input);
    if (!sameVoiceSession(authority.session, event.session)) throw new VoiceWriteRejected('stale');
    await this.database.durable(
      async () =>
        await this.database.db
          .transaction(async () => {
            const connection = this.database.db;
            this.guard.assertConnection(connection);
            const raw = (await connection
              .prepare(
                'SELECT s.record_json FROM voice_sessions s JOIN voice_session_owners o ON o.session_id = s.session_id AND o.generation = ? WHERE s.session_id = ?',
              )
              .get(authority.session.generation, authority.session.sessionId)) as { record_json: string } | undefined;
            const row = raw && sessionRecordSchema.parse(JSON.parse(raw.record_json));
            if (
              !row ||
              !sameVoiceSession(row.status.session, event.session) ||
              row.surfaceId !== authority.surfaceId ||
              row.config.pluginId !== authority.pluginId ||
              row.fixedConfigHash !== authority.fixedConfigHash ||
              ['ended', 'failed'].includes(row.status.state)
            )
              throw new VoiceWriteRejected('stale');
            const prior = (await connection
              .prepare(
                'SELECT seq, event_id, fingerprint FROM voice_received_events WHERE session_id = ? AND (seq = ? OR event_id = ?)',
              )
              .all(event.session.sessionId, event.seq, event.eventId)) as {
              seq: number;
              event_id: string;
              fingerprint: string;
            }[];
            const fingerprint = eventFingerprint(event);
            if (prior.length) {
              if (
                prior.length !== 1 ||
                prior[0].seq !== event.seq ||
                prior[0].event_id !== event.eventId ||
                prior[0].fingerprint !== fingerprint
              )
                throw new VoiceRecordConflict('ID_CONFLICT');
              return;
            }
            await connection
              .prepare('INSERT INTO voice_received_events VALUES (?, ?, ?, ?, 0)')
              .run(event.session.sessionId, event.seq, event.eventId, fingerprint);
          })
          .immediate(),
    );
  }

  /** Trusted T14 port, only on the transaction that durably accepts the corresponding lifecycle transition.
   * Transcript/input completions instead occur inside their owning repository mutations.
   */
  async completeLifecycle(connection: AsyncSqlite, session: SessionRef, input: VoicePluginSessionEvent): Promise<void> {
    this.guard.assertConnection(connection);
    const event = VoicePluginSessionEventSchema.parse(input);
    if (event.type !== 'pluginReady' && event.type !== 'pluginFailed') throw new VoiceRecordConflict('ID_CONFLICT');
    await completeVoiceEvent(connection, session, event, event.type, event.payload);
  }

  async positions(connection: AsyncSqlite, session: SessionRef) {
    await this.assertSession(connection, session);
    const latest = (await connection
      .prepare('SELECT COALESCE(MAX(revision), 0) AS n FROM voice_checkpoints WHERE chat_id = ?')
      .get(session.voiceChatRef.voiceChatId)) as { n: number };
    return {
      persistedStateRevision: latest.n,
      persistedHistorySeq: (await this.history.positions(connection, session)).closedThroughSeq,
    };
  }

  async finishReceipt(connection: AsyncSqlite, session: SessionRef, claim: VoiceFinishClaim) {
    await this.assertSession(connection, session);
    const row = (await connection
      .prepare(
        'SELECT checkpoint_json, session_json FROM voice_checkpoints WHERE chat_id = ? AND revision = ? AND session_id = ?',
      )
      .get(session.voiceChatRef.voiceChatId, claim.finalStateRevision, session.sessionId)) as
      { checkpoint_json: string; session_json: string } | undefined;
    if (!row || !sameVoiceSession(JSON.parse(row.session_json), session)) return undefined;
    const checkpoint = VoiceCheckpointSchema.parse(JSON.parse(row.checkpoint_json));
    const events = (await connection
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS receivedThroughSeq,
      COALESCE(MIN(CASE WHEN seq != position OR completed = 0 THEN position END) - 1, MAX(seq), 0) AS contiguousThroughSeq
      FROM (SELECT seq, completed, ROW_NUMBER() OVER (ORDER BY seq) AS position FROM voice_received_events WHERE session_id = ?)`,
      )
      .get(session.sessionId)) as { receivedThroughSeq: number; contiguousThroughSeq: number };
    return {
      session,
      checkpoint: { revision: checkpoint.revision, throughHistorySeq: checkpoint.throughHistorySeq },
      history: await this.history.positions(connection, session),
      events,
    };
  }

  private async assertSession(connection: AsyncSqlite, session: SessionRef): Promise<void> {
    this.guard.assertConnection(connection);
    const raw = (await connection
      .prepare('SELECT record_json FROM voice_sessions WHERE session_id = ?')
      .get(session.sessionId)) as { record_json: string } | undefined;
    if (!raw || !sameVoiceSession(sessionRecordSchema.parse(JSON.parse(raw.record_json)).status.session, session))
      throw new VoiceWriteRejected('stale');
  }
}
