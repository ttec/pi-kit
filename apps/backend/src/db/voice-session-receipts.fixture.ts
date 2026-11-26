import type { SessionRef } from '@pi-kit/protocol';
import type { AsyncSqlite } from './async-sqlite';
import { DatabaseService } from './database.service';
import { VoiceSessionReceiptReader, type VoiceFinishClaim } from './voice-session-receipts';

/** Test-only T13 substitute backed by committed rows, including unresolved history/event gaps. */
export class SqlReceiptFixture extends VoiceSessionReceiptReader {
  completeLifecycle(): never {
    throw new Error('Lifecycle event completion requires actual conversation receipts.');
  }
  constructor(private readonly database: DatabaseService) {
    super();
    this.ready = database.db.exec(`
      CREATE TABLE IF NOT EXISTS fixture_checkpoints (session_id TEXT, revision INTEGER, through_seq INTEGER, PRIMARY KEY(session_id, revision));
      CREATE TABLE IF NOT EXISTS fixture_history (session_id TEXT, seq INTEGER, committed INTEGER, PRIMARY KEY(session_id, seq));
      CREATE TABLE IF NOT EXISTS fixture_events (session_id TEXT, seq INTEGER, PRIMARY KEY(session_id, seq));
    `);
  }
  readonly ready: Promise<void>;
  async positions(connection: AsyncSqlite, session: SessionRef) {
    this.assertConnection(connection);
    return {
      persistedStateRevision: (
        (await connection
          .prepare('SELECT COALESCE(MAX(revision), 0) AS n FROM fixture_checkpoints WHERE session_id = ?')
          .get(session.sessionId)) as { n: number }
      ).n,
      persistedHistorySeq: (
        (await connection
          .prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM fixture_history WHERE session_id = ? AND committed = 1')
          .get(session.sessionId)) as { n: number }
      ).n,
    };
  }
  async finishReceipt(connection: AsyncSqlite, session: SessionRef, claim: VoiceFinishClaim) {
    this.assertConnection(connection);
    const checkpoint = (await connection
      .prepare(
        'SELECT revision, through_seq AS throughHistorySeq FROM fixture_checkpoints WHERE session_id = ? AND revision = ?',
      )
      .get(session.sessionId, claim.finalStateRevision)) as { revision: number; throughHistorySeq: number } | undefined;
    if (!checkpoint) return undefined;
    const history = (await connection
      .prepare('SELECT seq, committed FROM fixture_history WHERE session_id = ? ORDER BY seq')
      .all(session.sessionId)) as { seq: number; committed: number }[];
    const events = (await connection
      .prepare('SELECT seq FROM fixture_events WHERE session_id = ? ORDER BY seq')
      .all(session.sessionId)) as { seq: number }[];
    let closedThroughSeq = 0;
    for (const row of history) {
      if (!row.committed || row.seq !== closedThroughSeq + 1) break;
      closedThroughSeq = row.seq;
    }
    let contiguousThroughSeq = 0;
    for (const row of events) {
      if (row.seq !== contiguousThroughSeq + 1) break;
      contiguousThroughSeq = row.seq;
    }
    return {
      session,
      checkpoint,
      history: { closedThroughSeq, reservedThroughSeq: history[history.length - 1]?.seq ?? 0 },
      events: { contiguousThroughSeq, receivedThroughSeq: events[events.length - 1]?.seq ?? 0 },
    };
  }
  private assertConnection(connection: AsyncSqlite) {
    if (connection !== this.database.db) throw new Error('Receipt reads require the mutation transaction.');
  }
}
