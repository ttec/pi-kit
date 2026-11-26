import { Injectable } from '@nestjs/common';
import {
  VoiceSubmitTextParamsSchema,
  VoiceSubmitTextResultSchema,
  VoiceChatRefSchema,
  VoiceRevisionSchema,
  type VoicePluginSessionEvent,
  type VoiceChatRef,
} from '@pi-kit/protocol';
import { z } from 'zod';
import { DatabaseService } from './database.service';
import { completeVoiceEvent, VoiceRecordConflict } from './voice-conversation-records';
import { VoiceHistoryRepository } from './voice-history.repository';
import type { VoicePluginAuthority } from './voice-session.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';

interface InputRow {
  input_id: string;
  text: string;
  message_id: string;
  history_seq: number;
  status: 'stored' | 'unknown' | 'applied';
  session_id: string;
  attempt_session_id: string | null;
}
const appliedSchema = VoiceSubmitTextResultSchema.pick({ inputId: true, messageId: true });

@Injectable()
export class VoiceInputRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly guard: VoiceSessionWriteGuard,
    private readonly history: VoiceHistoryRepository,
  ) {}

  async submit(authority: VoicePluginAuthority, input: unknown) {
    const request = VoiceSubmitTextParamsSchema.parse(input);
    return await this.write(async () => {
      const binding = {
        surfaceId: authority.surfaceId,
        request: { category: 'newInput' as const, session: authority.session, surfaceId: authority.surfaceId },
      };
      await this.guard.assertAllowed(this.database.db, binding);
      const prior = await this.get(authority, request.inputId);
      if (prior) {
        if (prior.text !== request.text) throw new VoiceRecordConflict('ID_CONFLICT');
        return this.receipt(prior);
      }
      await this.guard.assertAllowed(this.database.db, binding);
      const message = await this.history.appendInput(this.database.db, authority, request.text);
      await this.guard.assertAllowed(this.database.db, binding);
      await this.database.db
        .prepare("INSERT INTO voice_inputs VALUES (?, ?, ?, ?, ?, ?, 'stored', NULL)")
        .run(
          authority.session.voiceChatRef.voiceChatId,
          request.inputId,
          authority.session.sessionId,
          request.text,
          message.messageId,
          message.historySeq,
        );
      return VoiceSubmitTextResultSchema.parse({ inputId: request.inputId, ...message, inputStatus: 'stored' });
    });
  }

  /** Commit before invoking the adapter. An unknown/applied input can never be automatically claimed again. */
  async claimApplication(authority: VoicePluginAuthority, inputId: string) {
    z.uuid().parse(inputId);
    return await this.write(async () => {
      const binding = this.appliedAuthority(authority, inputId);
      await this.guard.assertAllowed(this.database.db, binding);
      const row = await this.required(authority, inputId);
      if (row.status !== 'stored' || row.session_id !== authority.session.sessionId)
        return { claimed: false, ...this.receipt(row) };
      await this.guard.assertAllowed(this.database.db, binding);
      await this.database.db
        .prepare(
          "UPDATE voice_inputs SET status = 'unknown', attempt_session_id = ? WHERE chat_id = ? AND input_id = ?",
        )
        .run(authority.session.sessionId, authority.session.voiceChatRef.voiceChatId, inputId);
      return { claimed: true, ...this.receipt({ ...row, status: 'unknown' }) };
    });
  }

  async applied(authority: VoicePluginAuthority, input: unknown, event?: VoicePluginSessionEvent) {
    const request = appliedSchema.parse(input);
    return await this.write(async () => {
      const binding = this.appliedAuthority(authority, request.inputId);
      await this.guard.assertAllowed(this.database.db, binding);
      const row = await this.required(authority, request.inputId);
      if (
        row.message_id !== request.messageId ||
        row.attempt_session_id !== authority.session.sessionId ||
        row.status === 'stored'
      )
        throw new VoiceRecordConflict('ID_CONFLICT');
      await this.guard.assertAllowed(this.database.db, binding);
      await this.database.db
        .prepare("UPDATE voice_inputs SET status = 'applied' WHERE chat_id = ? AND input_id = ?")
        .run(authority.session.voiceChatRef.voiceChatId, request.inputId);
      if (event) {
        await this.guard.assertAllowed(this.database.db, binding);
        await completeVoiceEvent(this.database.db, authority.session, event, 'inputApplied', request);
      }
      return this.receipt({ ...row, status: 'applied' });
    });
  }

  /** Restricted runtime reconstruction data, never a model-history source or permission to replay work. */
  async forResume(input: VoiceChatRef, afterHistorySeq = 0, limit = 100) {
    const ref = VoiceChatRefSchema.parse(input);
    VoiceRevisionSchema.parse(afterHistorySeq);
    z.number().int().min(1).max(100).parse(limit);
    if (
      !(await this.database.db
        .prepare(
          'SELECT 1 FROM instance_identity i, voice_chats c WHERE i.singleton = 1 AND i.instance_id = ? AND c.id = ?',
        )
        .get(ref.instanceId, ref.voiceChatId))
    )
      throw new VoiceRecordConflict('INPUT_NOT_FOUND');
    return (
      (await this.database.db
        .prepare('SELECT * FROM voice_inputs WHERE chat_id = ? AND history_seq > ? ORDER BY history_seq LIMIT ?')
        .all(ref.voiceChatId, afterHistorySeq, limit)) as InputRow[]
    ).map((row) => ({ ...this.receipt(row), text: row.text }));
  }

  async unconfirmedMessages(ref: VoiceChatRef, messageIds: readonly string[]): Promise<ReadonlySet<string>> {
    if (!messageIds.length) return new Set<string>();
    const placeholders = messageIds.map(() => '?').join(',');
    const rows = (await this.database.db
      .prepare(
        `SELECT message_id FROM voice_inputs WHERE chat_id = ? AND message_id IN (${placeholders}) AND status <> 'applied'`,
      )
      .all(ref.voiceChatId, ...messageIds)) as { message_id: string }[];
    return new Set(rows.map(({ message_id }) => message_id));
  }

  private appliedAuthority(authority: VoicePluginAuthority, inputId: string) {
    return {
      surfaceId: authority.surfaceId,
      request: {
        category: 'inputApplied' as const,
        session: authority.session,
        pluginId: authority.pluginId,
        fixedConfigHash: authority.fixedConfigHash,
        inputId,
      },
    };
  }
  private async get(authority: VoicePluginAuthority, inputId: string): Promise<InputRow | undefined> {
    return (await this.database.db
      .prepare('SELECT * FROM voice_inputs WHERE chat_id = ? AND input_id = ?')
      .get(authority.session.voiceChatRef.voiceChatId, inputId)) as InputRow | undefined;
  }
  private async required(authority: VoicePluginAuthority, inputId: string): Promise<InputRow> {
    const row = await this.get(authority, inputId);
    if (!row) throw new VoiceRecordConflict('INPUT_NOT_FOUND');
    return row;
  }
  private receipt(row: InputRow) {
    return VoiceSubmitTextResultSchema.parse({
      inputId: row.input_id,
      messageId: row.message_id,
      historySeq: row.history_seq,
      inputStatus: row.status,
    });
  }
  private async write<T>(operation: () => Promise<T>): Promise<T> {
    return await this.database.durable(async () => await this.database.db.transaction(operation).immediate());
  }
}
