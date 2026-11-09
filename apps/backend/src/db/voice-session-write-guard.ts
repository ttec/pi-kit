import { Inject, Injectable } from '@nestjs/common';
import {
  VoiceSessionWriteGuardRequestSchema,
  type VoiceSessionWriteGuardRequest,
  type VoiceSessionWriteGuardResult,
} from '@pi-kit/protocol';
import type Database from 'better-sqlite3-multiple-ciphers';
import { DatabaseService } from './database.service';
import { fixedVoiceConfigHash, sessionRecordSchema } from './voice-session.schema';

export const VOICE_SESSION_CLOCK = Symbol('VOICE_SESSION_CLOCK');
export interface VoiceSessionClock {
  now(): number;
}
export interface VoiceWriteAuthority {
  request: VoiceSessionWriteGuardRequest;
  surfaceId: string;
}

export class VoiceWriteRejected extends Error {
  constructor(readonly reason: Exclude<VoiceSessionWriteGuardResult, { allowed: true }>['reason']) {
    super(`Voice session write rejected: ${reason}`);
  }
}

/** Db-only commit guard. Consumers own a synchronous transaction and mutate immediately after this call. */
@Injectable()
export class VoiceSessionWriteGuard {
  constructor(
    private readonly database: DatabaseService,
    @Inject(VOICE_SESSION_CLOCK) private readonly clock: VoiceSessionClock,
  ) {}

  now(): number {
    return this.clock.now();
  }

  assertTransaction(connection: Database.Database): void {
    if (connection !== this.database.db || !connection.inTransaction) {
      throw new Error('Voice writes require the owning database transaction.');
    }
  }

  assertAllowed(
    connection: Database.Database,
    authority: VoiceWriteAuthority,
  ): VoiceSessionWriteGuardResult & { allowed: true } {
    this.assertTransaction(connection);
    const request = VoiceSessionWriteGuardRequestSchema.parse(authority.request);
    const { session, category } = request;
    const raw = connection
      .prepare(
        `SELECT s.record_json FROM voice_session_owners o
      JOIN voice_sessions s ON s.session_id = o.session_id
      JOIN instance_identity i ON i.singleton = 1
      WHERE o.chat_id = ? AND o.generation = ? AND o.session_id = ? AND i.instance_id = ?`,
      )
      .get(session.voiceChatRef.voiceChatId, session.generation, session.sessionId, session.voiceChatRef.instanceId) as
      { record_json: string } | undefined;
    if (!raw) throw new VoiceWriteRejected('stale');
    const row = sessionRecordSchema.parse(JSON.parse(raw.record_json));
    if (row.surfaceId !== authority.surfaceId || (category === 'newInput' && request.surfaceId !== row.surfaceId)) {
      throw new VoiceWriteRejected('stale');
    }
    const metadata = connection
      .prepare('SELECT plugin_id, profile_id, config_schema_version, fixed_config FROM voice_chats WHERE id = ?')
      .get(session.voiceChatRef.voiceChatId) as {
      plugin_id: string;
      profile_id: string;
      config_schema_version: number;
      fixed_config: string;
    };
    const currentHash = fixedVoiceConfigHash({
      ...row.config,
      pluginId: metadata.plugin_id,
      profileId: metadata.profile_id,
      configSchemaVersion: metadata.config_schema_version,
      fixedConfig: JSON.parse(metadata.fixed_config),
    });
    if (
      currentHash !== row.fixedConfigHash ||
      ('pluginId' in request &&
        (request.pluginId !== row.config.pluginId || request.fixedConfigHash !== row.fixedConfigHash))
    )
      throw new VoiceWriteRejected('stale');
    const now = this.now();
    if (row.status.state === 'connected' && category !== 'finish') {
      if (now >= row.leaseUntil) throw new VoiceWriteRejected('deadlineExpired');
      return { allowed: true, state: 'connected', category };
    }
    if (row.status.state !== 'ending' || !row.end) throw new VoiceWriteRejected('inactive');
    if (now >= row.end.deadline) throw new VoiceWriteRejected('deadlineExpired');
    if (category === 'finish') {
      if (request.endId !== row.end.endId) throw new VoiceWriteRejected('notAdmitted');
    } else if (category === 'checkpoint' || category === 'finalTranscript') {
      const id = category === 'checkpoint' ? request.writeId : request.utteranceId;
      if (
        !connection
          .prepare('SELECT 1 FROM voice_session_admissions WHERE session_id = ? AND category = ? AND operation_id = ?')
          .get(session.sessionId, category, id)
      )
        throw new VoiceWriteRejected('notAdmitted');
    } else throw new VoiceWriteRejected('inactive');
    return { allowed: true, state: 'ending', category, endingDeadline: new Date(row.end.deadline).toISOString() };
  }

  /** Server admission occurs before an asynchronous operation starts, never as part of an ending write. */
  admit(
    connection: Database.Database,
    authority: VoiceWriteAuthority & {
      request: Extract<VoiceSessionWriteGuardRequest, { category: 'finalTranscript' | 'checkpoint' }>;
    },
  ): void {
    const result = this.assertAllowed(connection, authority);
    if (result.state !== 'connected') throw new VoiceWriteRejected('inactive');
    const { request } = authority;
    connection
      .prepare('INSERT OR IGNORE INTO voice_session_admissions VALUES (?, ?, ?)')
      .run(
        request.session.sessionId,
        request.category,
        request.category === 'checkpoint' ? request.writeId : request.utteranceId,
      );
  }
}
