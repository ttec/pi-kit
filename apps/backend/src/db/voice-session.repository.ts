import { randomUUID } from 'node:crypto';
import {
  SessionRefSchema,
  VoiceChatRefSchema,
  VoiceEndSessionParamsSchema,
  VoiceFinishSessionParamsSchema,
  VoicePluginConfigSnapshotSchema,
  VoicePluginSessionEventSchema,
  VoiceStartSessionParamsSchema,
  VOICE_SESSION_LIMITS,
  type SessionRef,
  type SessionStatusView,
  type VoiceChatRef,
  type VoiceEndSessionResult,
  type VoiceFinishSessionResult,
  type VoiceStartSessionResult,
} from '@pi-kit/protocol';
import type Database from 'better-sqlite3-multiple-ciphers';
import { z } from 'zod';
import { DatabaseService } from './database.service';
import {
  VoiceSessionReceiptReader,
  voiceFinishReceiptSchema,
  voiceStoredPositionsSchema,
} from './voice-session-receipts';
import {
  challengeRecordSchema,
  fixedVoiceConfigHash,
  nextVoiceCounter,
  sessionRecordSchema,
  startRecordSchema,
  type SessionRecord,
  type StartRecord,
} from './voice-session.schema';
import { VoiceSessionWriteGuard, VoiceWriteRejected } from './voice-session-write-guard';

export interface VoicePluginAuthority {
  session: SessionRef;
  surfaceId: string;
  pluginId: string;
  fixedConfigHash: string;
}
interface StoredVoiceConfig {
  pluginId: string;
  profileId: string;
  configSchemaVersion: number;
  fixed_config: string;
  mutable_config: string;
  configRevision: number;
  provenance: string;
}
interface SessionOwner {
  generation: number;
  session_id: string | null;
}
interface AudioAuthorityRow extends StoredVoiceConfig {
  workspace_cwd: unknown;
  instance_id: string | null;
  record_json: string | null;
  generation: number | null;
  session_id: string | null;
}
type StartRequest = z.infer<typeof VoiceStartSessionParamsSchema>;
type StartResult =
  | VoiceStartSessionResult
  | { kind: 'idConflict' | 'pending' }
  | {
      kind: 'conflict';
      status: SessionStatusView;
      takeover?: { token: string; expiresAt: string };
    };
type EndRequest = z.infer<typeof VoiceEndSessionParamsSchema>;
type FinishRequest = z.infer<typeof VoiceFinishSessionParamsSchema>;

/** An issued object is required; a copied ID is not host admission authority. */
export interface VoiceSurfaceAdmission {
  readonly id: string;
}
const SURFACE_ADMISSION_ALLOWANCE_MS = 5000;

/**
 * T13 must compose this repository with its real receipt reader; T14 owns service/lifecycle wiring.
 * All state transitions and operation journals commit together. No domain SQL or callback port is exposed.
 */
export class VoiceSessionRepository {
  private admissions = new WeakMap<VoiceSurfaceAdmission, { startId: string; surfaceId: string }>();
  private audioAuthorityRead?: Database.Statement<[sessionId: string, chatId: string], AudioAuthorityRow>;
  constructor(
    private readonly database: DatabaseService,
    private readonly guard: VoiceSessionWriteGuard,
    private readonly receipts: VoiceSessionReceiptReader,
  ) {}

  start(input: StartRequest): StartResult {
    const request = VoiceStartSessionParamsSchema.parse(input);
    return this.write(() => {
      this.expireAdmissions();
      return this.startWithin(request);
    });
  }

  replayStart(input: StartRequest): StartResult | undefined {
    const request = VoiceStartSessionParamsSchema.parse(input);
    return this.write(() => (this.startRecord(request.startId) ? this.startWithin(request) : undefined));
  }

  /** Validate and bind prospective ownership before the host disrupts another chat on this surface. */
  prepareSurfaceStart(input: StartRequest, predecessor?: VoicePluginAuthority) {
    const request = VoiceStartSessionParamsSchema.parse(input);
    return this.write(() => {
      this.expireAdmissions();
      if (this.startRecord(request.startId)) return { kind: 'replay' as const, result: this.startWithin(request) };
      // Preserve a legacy takeover's eventual assignment; a new gate cannot overtake its surface reservation.
      const legacy = this.database.db
        .prepare(
          `SELECT 1 FROM voice_session_starts
        WHERE json_extract(record_json, '$.request.surfaceId') = ?
        AND json_extract(record_json, '$.surfaceAdmission') IS NULL
        AND json_extract(record_json, '$.sessionId') IS NULL
        AND json_extract(record_json, '$.outgoingSessionId') IS NOT NULL
        AND json_extract(record_json, '$.abandoned') = 0`,
        )
        .get(request.surfaceId);
      if (legacy) return { kind: 'replay' as const, result: { kind: 'pending' as const } };
      let predecessorDeadline = this.guard.now();
      if (predecessor) {
        const row = this.authorized(predecessor, true);
        if (
          row.surfaceId !== request.surfaceId ||
          row.status.session.voiceChatRef.voiceChatId === request.voiceChatRef.voiceChatId
        )
          throw new VoiceWriteRejected('stale');
        predecessorDeadline = row.end?.deadline ?? this.guard.now() + row.policy.endingSeconds * 1000;
      }
      const gate = {
        id: randomUUID(),
        released: false,
        ...(predecessor ? { predecessorSessionId: predecessor.session.sessionId } : {}),
        expiresAt: Math.max(this.guard.now(), predecessorDeadline) + SURFACE_ADMISSION_ALLOWANCE_MS,
      };
      const result = this.startWithin(request, gate);
      const saved = this.startRecord(request.startId);
      if (saved?.surfaceAdmission?.id !== gate.id) return { kind: 'replay' as const, result };
      const admission = Object.freeze({ id: gate.id });
      this.admissions.set(admission, { startId: request.startId, surfaceId: request.surfaceId });
      return { kind: 'prepared' as const, admission };
    });
  }

  /** The host checks its issued surface immediately before this call; T12 proves the predecessor is terminal. */
  releaseSurfaceStart(admission: VoiceSurfaceAdmission): StartResult {
    return this.write(() => {
      const start = this.admittedStart(admission);
      const gate = required(start.surfaceAdmission);
      if (start.abandoned || this.guard.now() >= gate.expiresAt) {
        this.abandonStart(start);
        return { kind: 'pending' };
      }
      if (start.sessionId) return this.startResult(start);
      if (gate.predecessorSessionId && !isTerminal(required(this.session(gate.predecessorSessionId))))
        return { kind: 'pending' };
      if (start.outgoingSessionId) {
        const outgoing = required(this.session(start.outgoingSessionId));
        this.expire(outgoing);
        if (!isTerminal(outgoing)) return this.startResult(start);
      }
      gate.released = true;
      this.saveStart(start);
      this.assign(start);
      return this.startResult(required(this.startRecord(start.request.startId)));
    });
  }

  abandonSurfaceStart(admission: VoiceSurfaceAdmission): void {
    this.write(() => this.abandonStart(this.admittedStart(admission)));
  }

  completeSurfaceStart(admission: VoiceSurfaceAdmission): void {
    this.write(() => {
      const start = this.admittedStart(admission);
      if (start.abandoned) return;
      if (!start.sessionId || this.guard.now() >= required(start.surfaceAdmission).expiresAt)
        throw new VoiceWriteRejected('inactive');
      // Removing the gate is the durable launch acknowledgement; assignment alone does not release the hold.
      delete start.surfaceAdmission;
      this.saveStart(start);
    });
    this.admissions.delete(admission);
  }

  private admittedStart(admission: VoiceSurfaceAdmission): StartRecord {
    const issued = this.admissions.get(admission);
    if (!issued) throw new VoiceWriteRejected('stale');
    const start = this.startRecord(issued.startId);
    if (!start || start.request.surfaceId !== issued.surfaceId || start.surfaceAdmission?.id !== admission.id)
      throw new VoiceWriteRejected('stale');
    return start;
  }

  private startWithin(request: StartRequest, gate?: StartRecord['surfaceAdmission']): StartResult {
    this.assertLocalChat(request.voiceChatRef);
    const previous = this.startRecord(request.startId);
    if (previous) {
      if (
        previous.request.surfaceId !== request.surfaceId ||
        previous.request.voiceChatRef.voiceChatId !== request.voiceChatRef.voiceChatId ||
        previous.request.voiceChatRef.instanceId !== request.voiceChatRef.instanceId
      )
        return { kind: 'idConflict' };
      const recordedId = previous.sessionId ?? previous.outgoingSessionId;
      const recorded = recordedId ? this.session(recordedId) : undefined;
      const owner = this.owner(request.voiceChatRef.voiceChatId);
      if (recorded && owner?.session_id === recorded.status.session.sessionId) this.expire(recorded);
      return this.startResult(required(this.startRecord(request.startId)));
    }
    const held = this.database.db
      .prepare(
        `SELECT 1 FROM voice_session_starts WHERE (chat_id = ? OR json_extract(record_json, '$.request.surfaceId') = ?)
        AND json_extract(record_json, '$.surfaceAdmission') IS NOT NULL
        AND json_extract(record_json, '$.abandoned') = 0`,
      )
      .get(request.voiceChatRef.voiceChatId, request.surfaceId);
    if (held) return { kind: 'pending' };
    let current = this.current(request.voiceChatRef.voiceChatId);
    if (current) {
      this.expire(current);
      current = this.current(request.voiceChatRef.voiceChatId);
    }
    if (request.takeover) {
      const raw = this.database.db
        .prepare('SELECT record_json FROM voice_session_challenges WHERE token = ?')
        .get(request.takeover.token) as { record_json: string } | undefined;
      const challenge = raw && challengeRecordSchema.parse(JSON.parse(raw.record_json));
      if (!current) throw new VoiceWriteRejected('stale');
      if (
        !challenge ||
        Date.parse(challenge.expiresAt) <= this.guard.now() ||
        challenge.startId !== request.startId ||
        challenge.surfaceId !== request.surfaceId ||
        !sameSession(challenge.session, current.status.session) ||
        challenge.statusRevision !== current.status.statusRevision ||
        current.replacementStartId !== undefined ||
        isTerminal(current)
      )
        return { kind: 'conflict', status: current.status };
      const start = this.newStart(request, gate);
      if (start.surfaceAdmission)
        start.surfaceAdmission.expiresAt = Math.max(
          start.surfaceAdmission.expiresAt,
          (current.end?.deadline ?? this.guard.now() + current.policy.endingSeconds * 1000) +
            SURFACE_ADMISSION_ALLOWANCE_MS,
        );
      start.outgoingSessionId = current.status.session.sessionId;
      this.saveStart(start);
      current.replacementStartId = request.startId;
      if (current.status.state === 'ending') {
        this.transition(current, 'ending');
        this.saveSession(current);
      } else {
        this.beginEnding(current, { endId: randomUUID(), reason: 'takeover' }, this.guard.now());
      }
      return this.startResult(start);
    }
    if (current && !isTerminal(current)) {
      const expiresAt = new Date(this.guard.now() + VOICE_SESSION_LIMITS.takeoverSeconds * 1000).toISOString();
      const token = randomUUID();
      this.database.db.prepare('INSERT INTO voice_session_challenges VALUES (?, ?)').run(
        token,
        JSON.stringify({
          session: current.status.session,
          statusRevision: current.status.statusRevision,
          surfaceId: request.surfaceId,
          startId: request.startId,
          expiresAt,
        }),
      );
      return { kind: 'conflict', status: current.status, takeover: { token, expiresAt } };
    }
    const start = this.newStart(request, gate);
    this.saveStart(start);
    this.assign(start);
    return this.startResult(start);
  }

  status(ref: VoiceChatRef): SessionStatusView | undefined {
    this.assertLocalChat(VoiceChatRefSchema.parse(ref));
    return this.current(ref.voiceChatId)?.status;
  }

  /** Host-only bootstrap metadata. External adapters receive scoped authority through T14 authentication. */
  binding(session: SessionRef): VoicePluginAuthority {
    const row = this.session(SessionRefSchema.parse(session).sessionId);
    if (!row || !sameSession(row.status.session, session)) throw new VoiceWriteRejected('stale');
    return {
      session: row.status.session,
      surfaceId: row.surfaceId,
      pluginId: row.config.pluginId,
      fixedConfigHash: row.fixedConfigHash,
    };
  }

  snapshot(session: SessionRef): SessionRecord {
    const row = this.session(SessionRefSchema.parse(session).sessionId);
    if (!row || !sameSession(row.status.session, session)) throw new VoiceWriteRejected('stale');
    return row;
  }

  /** Clock-aware read fence; scheduled maintenance is not the authority for an active lease. */
  assertCurrent(authority: VoicePluginAuthority, ending = false): void {
    this.assertDeadline(this.authorized(authority, true), ending);
  }

  /** Audio callback fence. False means the local chat or its known workspace is unavailable. */
  assertCurrentAudio(authority: VoicePluginAuthority): boolean {
    const session = SessionRefSchema.parse(authority.session);
    const { instanceId, voiceChatId } = session.voiceChatRef;
    // Reuse only the statement on this repository's owning connection. Each callback reads fresh rows.
    this.audioAuthorityRead ??= this.database.db.prepare<[sessionId: string, chatId: string], AudioAuthorityRow>(
      `SELECT c.plugin_id AS pluginId, c.profile_id AS profileId, c.config_schema_version AS configSchemaVersion,
        c.fixed_config, c.mutable_config, c.config_revision AS configRevision, c.provenance,
        w.cwd AS workspace_cwd, i.instance_id, s.record_json, o.session_id, o.generation
      FROM voice_chats c
      LEFT JOIN workspaces w ON w.cwd = c.project_cwd COLLATE BINARY AND w.forgotten = 0
      LEFT JOIN instance_identity i ON i.singleton = 1
      LEFT JOIN voice_sessions s ON s.session_id = ?
      LEFT JOIN voice_session_owners o ON o.chat_id = c.id
      WHERE c.id = ?`,
    );
    const raw = this.audioAuthorityRead.get(session.sessionId, voiceChatId);
    if (!raw) return false;
    const config = decodeConfig(raw);
    if (typeof raw.workspace_cwd !== 'string') return false;
    if (fixedVoiceConfigHash(config) !== authority.fixedConfigHash || raw.instance_id !== instanceId)
      throw new VoiceWriteRejected('stale');
    const row = raw.record_json === null ? undefined : decodeSession(raw.record_json);
    // The record hash must equal the same authority hash just compared with the current config.
    assertSessionBinding(row, session, authority);
    if (!isCurrentOwner(raw, session)) throw new VoiceWriteRejected('stale');
    this.assertDeadline(row, false);
    return true;
  }

  /** Completes observed lifecycle evidence on the actual transition transaction. */
  lifecycle(authority: VoicePluginAuthority, input: unknown): SessionStatusView {
    const event = VoicePluginSessionEventSchema.parse(input);
    if (
      (event.type !== 'pluginReady' && event.type !== 'pluginFailed') ||
      !sameSession(event.session, authority.session)
    )
      throw new VoiceWriteRejected('stale');
    const outcome = this.write(() => {
      const row = this.authorized(authority, true);
      this.expire(row);
      if (event.type === 'pluginReady') {
        if (row.status.state !== 'starting' && row.status.state !== 'connected')
          return { accepted: false, status: row.status };
        if (row.status.state === 'starting') {
          this.transition(row, 'connected');
          row.leaseUntil = this.guard.now() + VOICE_SESSION_LIMITS.heartbeatTimeoutSeconds * 1000;
          this.saveSession(row);
        }
      } else {
        if (row.status.state !== 'starting' && row.status.state !== 'connected' && row.status.state !== 'ending')
          return { accepted: false, status: row.status };
        this.beginEnding(row, { endId: randomUUID(), reason: 'failure' }, this.guard.now());
      }
      this.receipts.completeLifecycle(this.database.db, authority.session, event);
      return { accepted: true, status: row.status };
    });
    if (!outcome.accepted) throw new VoiceWriteRejected('inactive');
    return outcome.status;
  }

  ready(authority: VoicePluginAuthority): SessionStatusView {
    const status = this.write(() => {
      const row = this.authorized(authority, true);
      this.expire(row);
      if (row.status.state !== 'starting') return row.status;
      this.transition(row, 'connected');
      row.leaseUntil = this.guard.now() + VOICE_SESSION_LIMITS.heartbeatTimeoutSeconds * 1000;
      this.saveSession(row);
      return row.status;
    });
    if (status.state !== 'connected') throw new VoiceWriteRejected('inactive');
    return status;
  }

  heartbeat(authority: VoicePluginAuthority): SessionStatusView {
    return this.write(() => {
      const row = this.authorized(authority, true);
      // Do not roll back deadline transitions when rejecting an expired heartbeat.
      this.expire(row);
      if (row.status.state !== 'starting' && row.status.state !== 'connected') return row.status;
      row.lastHeartbeatAt = this.guard.now();
      row.leaseUntil = this.guard.now() + VOICE_SESSION_LIMITS.heartbeatTimeoutSeconds * 1000;
      this.saveSession(row);
      return row.status;
    });
  }

  fail(authority: VoicePluginAuthority): SessionStatusView {
    return this.write(() => {
      const row = this.authorized(authority, true);
      this.expire(row);
      if (row.status.state === 'starting' || row.status.state === 'connected') {
        this.beginEnding(row, { endId: randomUUID(), reason: 'failure' }, this.guard.now());
      }
      return row.status;
    });
  }

  end(session: SessionRef, surfaceId: string, input: EndRequest): VoiceEndSessionResult | { kind: 'idConflict' } {
    const request = VoiceEndSessionParamsSchema.parse(input);
    return this.write(() => {
      const row = this.session(SessionRefSchema.parse(session).sessionId);
      if (!row || !sameSession(row.status.session, session) || row.surfaceId !== surfaceId)
        throw new VoiceWriteRejected('stale');
      this.expire(row);
      if (row.end) {
        if (row.end.endId !== request.endId || row.end.reason !== request.reason) return { kind: 'idConflict' };
      } else {
        this.authorized(this.binding(session), true);
        this.beginEnding(row, request, this.guard.now());
      }
      this.expire(row);
      return this.endResult(row);
    });
  }

  finish(
    authority: VoicePluginAuthority,
    input: FinishRequest,
  ): VoiceFinishSessionResult | { kind: 'pending' | 'idConflict' } {
    const claim = VoiceFinishSessionParamsSchema.parse(input);
    return this.write(() => {
      const row = this.authorized(authority, false);
      if (!row.end || claim.endId !== row.end.endId) throw new VoiceWriteRejected('notAdmitted');
      if (row.finishClaim && JSON.stringify(row.finishClaim) !== JSON.stringify(claim)) return { kind: 'idConflict' };
      if (row.finish) return row.finish;
      this.authorized(authority, true);
      this.expire(row);
      if (row.finish) return row.finish;
      this.guard.assertAllowed(this.database.db, {
        surfaceId: authority.surfaceId,
        request: {
          category: 'finish',
          session: authority.session,
          pluginId: authority.pluginId,
          fixedConfigHash: authority.fixedConfigHash,
          endId: claim.endId,
        },
      });
      const proof = this.receipts.finishReceipt(this.database.db, authority.session, claim);
      if (!proof) return { kind: 'pending' };
      const receipt = voiceFinishReceiptSchema.parse(proof);
      const positions = voiceStoredPositionsSchema.parse(this.receipts.positions(this.database.db, authority.session));
      if (
        !sameSession(receipt.session, authority.session) ||
        receipt.checkpoint.revision !== claim.finalStateRevision ||
        receipt.checkpoint.throughHistorySeq !== claim.throughHistorySeq ||
        receipt.history.closedThroughSeq !== claim.throughHistorySeq ||
        receipt.history.reservedThroughSeq !== claim.throughHistorySeq ||
        receipt.events.contiguousThroughSeq !== claim.lastEventSeq ||
        receipt.events.receivedThroughSeq !== claim.lastEventSeq ||
        positions.persistedStateRevision !== claim.finalStateRevision ||
        positions.persistedHistorySeq !== claim.throughHistorySeq
      )
        return { kind: 'pending' };
      row.finishClaim = claim;
      return this.close(row, row.end.reason === 'failure' || row.end.reason === 'connectionLost' ? 'failed' : 'saved');
    });
  }

  /** Explicit timer port: T14 owns scheduling and shutdown quiescence. */
  maintain(): void {
    this.write(() => {
      this.expireAdmissions();
      for (const row of this.currentSessions()) this.expire(row);
      this.database.db
        .prepare("DELETE FROM voice_session_challenges WHERE json_extract(record_json, '$.expiresAt') <= ?")
        .run(new Date(this.guard.now()).toISOString());
    });
  }

  /** Invoke once before admissions after a backend restart. Never revive pre-restart reservations. */
  recover(): void {
    this.write(() => {
      for (const start of this.pendingAdmissions()) this.abandonStart(start);
      for (const row of this.currentSessions()) {
        if (!isTerminal(row)) {
          if (row.replacementStartId) {
            const start = required(this.startRecord(row.replacementStartId));
            start.abandoned = true;
            this.saveStart(start);
            delete row.replacementStartId;
          }
          if (!row.end) this.beginEnding(row, { endId: randomUUID(), reason: 'failure' }, this.guard.now());
          this.close(row, 'failed');
        }
        const owner = required(this.owner(row.status.session.voiceChatRef.voiceChatId));
        this.database.db
          .prepare('UPDATE voice_session_owners SET generation = ? WHERE chat_id = ?')
          .run(nextVoiceCounter(owner.generation), row.status.session.voiceChatRef.voiceChatId);
      }
      this.database.db.prepare('DELETE FROM voice_session_challenges').run();
    });
    this.admissions = new WeakMap();
  }

  private write<T>(operation: () => T): T {
    return this.database.durable(() => this.database.db.transaction(operation).immediate());
  }

  private pendingAdmissions(): StartRecord[] {
    return (
      this.database.db
        .prepare(
          `SELECT record_json FROM voice_session_starts
      WHERE json_extract(record_json, '$.surfaceAdmission') IS NOT NULL
      AND json_extract(record_json, '$.abandoned') = 0`,
        )
        .all() as { record_json: string }[]
    ).map(({ record_json }) => startRecordSchema.parse(JSON.parse(record_json)));
  }

  private expireAdmissions(): void {
    for (const start of this.pendingAdmissions())
      if (this.guard.now() >= required(start.surfaceAdmission).expiresAt) this.abandonStart(start);
  }

  private abandonStart(start: StartRecord): void {
    if (start.abandoned) return;
    start.abandoned = true;
    this.saveStart(start);
    if (start.outgoingSessionId) {
      const outgoing = this.session(start.outgoingSessionId);
      if (outgoing?.replacementStartId === start.request.startId) {
        delete outgoing.replacementStartId;
        this.saveSession(outgoing);
      }
    }
    if (start.sessionId) {
      const assigned = required(this.session(start.sessionId));
      if (!isTerminal(assigned))
        this.beginEnding(assigned, { endId: randomUUID(), reason: 'connectionLost' }, this.guard.now());
    }
  }

  private assertLocalChat(ref: VoiceChatRef): void {
    if (
      !this.database.db
        .prepare(
          'SELECT 1 FROM instance_identity i, voice_chats c WHERE i.singleton = 1 AND i.instance_id = ? AND c.id = ?',
        )
        .get(ref.instanceId, ref.voiceChatId)
    )
      throw new VoiceWriteRejected('stale');
  }

  private newStart(request: StartRequest, surfaceAdmission?: StartRecord['surfaceAdmission']): StartRecord {
    const snapshot = this.config(request.voiceChatRef.voiceChatId);
    const policy = this.database.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get(`voice-plugin-policy:${snapshot.pluginId}`) as { value_json: string } | undefined;
    const ending = this.database.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('voice:endingSeconds') as { value_json: string } | undefined;
    const { takeover: _takeover, ...identity } = request;
    return startRecordSchema.parse({
      request: identity,
      ...(surfaceAdmission ? { surfaceAdmission } : {}),
      config: snapshot,
      policy: {
        ...(policy ? JSON.parse(policy.value_json) : {}),
        ...(ending ? { endingSeconds: JSON.parse(ending.value_json) } : {}),
      },
    });
  }

  private config(chatId: string) {
    const config = this.database.db
      .prepare(
        `SELECT plugin_id AS pluginId, profile_id AS profileId,
      config_schema_version AS configSchemaVersion, fixed_config, mutable_config, config_revision AS configRevision, provenance
      FROM voice_chats WHERE id = ?`,
      )
      .get(chatId) as StoredVoiceConfig;
    return decodeConfig(config);
  }

  private assign(start: StartRecord): void {
    if (start.abandoned) return;
    if (start.surfaceAdmission) {
      const gate = start.surfaceAdmission;
      if (this.guard.now() >= gate.expiresAt) {
        this.abandonStart(start);
        return;
      }
      if (
        !gate.released ||
        (gate.predecessorSessionId && !isTerminal(required(this.session(gate.predecessorSessionId))))
      )
        return;
    }
    const chatId = start.request.voiceChatRef.voiceChatId;
    const generation = nextVoiceCounter(this.owner(chatId)?.generation ?? 0);
    const now = this.guard.now();
    const row: SessionRecord = {
      status: {
        session: { voiceChatRef: start.request.voiceChatRef, sessionId: randomUUID(), generation },
        state: 'starting',
        statusRevision: 1,
      },
      surfaceId: start.request.surfaceId,
      startId: start.request.startId,
      config: start.config,
      fixedConfigHash: fixedVoiceConfigHash(start.config),
      policy: start.policy,
      startDeadline: now + VOICE_SESSION_LIMITS.startingSeconds * 1000,
      leaseUntil: now + VOICE_SESSION_LIMITS.heartbeatTimeoutSeconds * 1000,
    };
    start.sessionId = row.status.session.sessionId;
    this.saveSession(row);
    this.database.db
      .prepare(
        `INSERT INTO voice_session_owners VALUES (?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET generation = excluded.generation, session_id = excluded.session_id`,
      )
      .run(chatId, generation, row.status.session.sessionId);
    this.saveStart(start);
  }

  private startResult(start: StartRecord): StartResult {
    if (start.sessionId)
      return {
        kind: 'assigned',
        startId: start.request.startId,
        status: required(this.session(start.sessionId)).status,
      };
    if (!start.outgoingSessionId || (start.abandoned && start.surfaceAdmission)) return { kind: 'pending' };
    const outgoing = required(this.session(required(start.outgoingSessionId)));
    if (start.surfaceAdmission && outgoing.status.state !== 'ending') return { kind: 'pending' };
    if (start.abandoned || outgoing.status.state !== 'ending') {
      return {
        kind: 'conflict',
        status: this.current(start.request.voiceChatRef.voiceChatId)?.status ?? outgoing.status,
      };
    }
    return { kind: 'reserved', startId: start.request.startId, status: { ...outgoing.status, state: 'ending' } };
  }

  private authorized(authority: VoicePluginAuthority, current: boolean): SessionRecord {
    const session = SessionRefSchema.parse(authority.session);
    this.assertLocalChat(session.voiceChatRef);
    const row = this.session(session.sessionId);
    const owner = this.owner(session.voiceChatRef.voiceChatId);
    assertSessionBinding(row, session, authority);
    if (current && !isCurrentOwner(owner, session)) throw new VoiceWriteRejected('stale');
    // Re-read immutable metadata as well as the server-bound assignment.
    if (fixedVoiceConfigHash(this.config(session.voiceChatRef.voiceChatId)) !== row.fixedConfigHash) {
      throw new VoiceWriteRejected('stale');
    }
    return row;
  }

  private beginEnding(row: SessionRecord, request: EndRequest, at: number): void {
    if (row.end) return;
    this.transition(row, 'ending');
    row.end = { ...request, deadline: at + row.policy.endingSeconds * 1000 };
    this.saveSession(row);
  }

  private assertDeadline(row: SessionRecord, ending: boolean): void {
    const now = this.guard.now();
    if (row.status.state === 'starting' && now < row.startDeadline) return;
    if (row.status.state === 'connected' && now < row.leaseUntil) return;
    if (ending && row.status.state === 'ending' && row.end && now < row.end.deadline) return;
    throw new VoiceWriteRejected('inactive');
  }

  private expire(row: SessionRecord): void {
    const now = this.guard.now();
    if (row.status.state === 'starting' && now >= row.startDeadline) {
      this.beginEnding(row, { endId: randomUUID(), reason: 'failure' }, row.startDeadline);
    } else if (row.status.state === 'connected' && now >= row.leaseUntil) {
      this.beginEnding(row, { endId: randomUUID(), reason: 'connectionLost' }, row.leaseUntil);
    }
    if (row.status.state === 'ending' && row.end && now >= row.end.deadline) this.close(row, 'timedOut');
  }

  private close(row: SessionRecord, outcome: VoiceFinishSessionResult['outcome']): VoiceFinishSessionResult {
    const positions = voiceStoredPositionsSchema.parse(this.receipts.positions(this.database.db, row.status.session));
    const end = required(row.end);
    const result = { endId: end.endId, outcome, ...positions };
    row.finish = result;
    this.transition(
      row,
      outcome === 'failed' || end.reason === 'failure' || end.reason === 'connectionLost' ? 'failed' : 'ended',
    );
    this.saveSession(row);
    if (row.replacementStartId) this.assign(required(this.startRecord(row.replacementStartId)));
    return result;
  }

  private endResult(row: SessionRecord): VoiceEndSessionResult {
    const end = required(row.end);
    if (row.status.state === 'ending')
      return {
        endId: end.endId,
        status: { ...row.status, state: 'ending' },
        endingDeadline: new Date(end.deadline).toISOString(),
      };
    if (row.status.state === 'ended' || row.status.state === 'failed')
      return { endId: end.endId, status: { ...row.status, state: row.status.state } };
    throw new Error('Expected ending or terminal session.');
  }

  private transition(row: SessionRecord, state: SessionStatusView['state']): void {
    row.status = { ...row.status, state, statusRevision: nextVoiceCounter(row.status.statusRevision) };
  }

  private owner(chatId: string) {
    return this.database.db
      .prepare('SELECT generation, session_id FROM voice_session_owners WHERE chat_id = ?')
      .get(chatId) as SessionOwner | undefined;
  }
  private current(chatId: string) {
    const owner = this.owner(chatId);
    return owner?.session_id ? this.session(owner.session_id) : undefined;
  }
  private currentSessions() {
    return (
      this.database.db
        .prepare(
          'SELECT s.record_json FROM voice_sessions s JOIN voice_session_owners o ON o.session_id = s.session_id',
        )
        .all() as { record_json: string }[]
    ).map((row) => decodeSession(row.record_json));
  }
  private session(id: string): SessionRecord | undefined {
    const row = this.database.db.prepare('SELECT record_json FROM voice_sessions WHERE session_id = ?').get(id) as
      { record_json: string } | undefined;
    return row && decodeSession(row.record_json);
  }
  private startRecord(id: string): StartRecord | undefined {
    const row = this.database.db.prepare('SELECT record_json FROM voice_session_starts WHERE start_id = ?').get(id) as
      { record_json: string } | undefined;
    return row && startRecordSchema.parse(JSON.parse(row.record_json));
  }
  private saveSession(row: SessionRecord): void {
    this.database.db
      .prepare(
        `INSERT INTO voice_sessions VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET record_json = excluded.record_json`,
      )
      .run(
        row.status.session.sessionId,
        row.status.session.voiceChatRef.voiceChatId,
        JSON.stringify(sessionRecordSchema.parse(row)),
      );
  }
  private saveStart(row: StartRecord): void {
    this.database.db
      .prepare(
        `INSERT INTO voice_session_starts VALUES (?, ?, ?) ON CONFLICT(start_id) DO UPDATE SET record_json = excluded.record_json`,
      )
      .run(row.request.startId, row.request.voiceChatRef.voiceChatId, JSON.stringify(startRecordSchema.parse(row)));
  }
}

function decodeConfig({
  pluginId,
  profileId,
  configSchemaVersion,
  fixed_config,
  mutable_config,
  configRevision,
  provenance,
}: StoredVoiceConfig) {
  return VoicePluginConfigSnapshotSchema.parse({
    pluginId,
    profileId,
    configSchemaVersion,
    fixedConfig: JSON.parse(fixed_config),
    mutableConfig: JSON.parse(mutable_config),
    configRevision,
    provenance: JSON.parse(provenance),
  });
}

function decodeSession(json: string): SessionRecord {
  return sessionRecordSchema.parse(JSON.parse(json));
}

function assertSessionBinding(
  row: SessionRecord | undefined,
  session: SessionRef,
  authority: VoicePluginAuthority,
): asserts row is SessionRecord {
  if (
    !row ||
    !sameSession(row.status.session, session) ||
    row.surfaceId !== authority.surfaceId ||
    row.config.pluginId !== authority.pluginId ||
    row.fixedConfigHash !== authority.fixedConfigHash
  )
    throw new VoiceWriteRejected('stale');
}

function isCurrentOwner(owner: Pick<AudioAuthorityRow, 'session_id' | 'generation'> | undefined, session: SessionRef) {
  return owner?.session_id === session.sessionId && owner.generation === session.generation;
}

function isTerminal(row: SessionRecord): boolean {
  return row.status.state === 'ended' || row.status.state === 'failed';
}
function sameSession(a: SessionRef, b: SessionRef): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.generation === b.generation &&
    a.voiceChatRef.instanceId === b.voiceChatRef.instanceId &&
    a.voiceChatRef.voiceChatId === b.voiceChatRef.voiceChatId
  );
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('The durable voice ownership journal is incomplete.');
  return value;
}
