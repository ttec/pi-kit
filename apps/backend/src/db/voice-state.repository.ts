import { Injectable } from '@nestjs/common';
import {
  VoiceCheckpointSchema,
  VoiceSavePluginStateParamsSchema,
  VoiceSavePluginStateResultSchema,
  VoiceChatRefSchema,
  type VoiceChatRef,
} from '@pi-kit/protocol';
import { z } from 'zod';
import { DatabaseService } from './database.service';
import { canonicalVoiceJson, VoiceRecordConflict } from './voice-conversation-records';
import { VoiceHistoryRepository } from './voice-history.repository';
import type { VoicePluginAuthority } from './voice-session.repository';
import { nextVoiceCounter } from './voice-session.schema';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';

interface CheckpointRow {
  revision: number;
  request_json: string;
  checkpoint_json: string;
  receipt_json: string;
  session_json: string;
}

@Injectable()
export class VoiceStateRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly guard: VoiceSessionWriteGuard,
    private readonly history: VoiceHistoryRepository,
  ) {}

  /** Call before starting an asynchronous write. Ending can finish this admission, never create another one. */
  async admit(authority: VoicePluginAuthority, writeId: string): Promise<void> {
    z.uuid().parse(writeId);
    await this.database.durable(
      async () =>
        await this.database.db
          .transaction(async () => await this.guard.admit(this.database.db, this.binding(authority, writeId)))
          .immediate(),
    );
  }

  /** JSON remains opaque. The runtime must exclude credentials before invoking this persistence boundary. */
  async save(authority: VoicePluginAuthority, input: unknown) {
    const request = VoiceSavePluginStateParamsSchema.parse(input);
    const identity = canonicalVoiceJson({
      session: authority.session,
      pluginId: authority.pluginId,
      fixedConfigHash: authority.fixedConfigHash,
      request,
    });
    return await this.database.durable(
      async () =>
        await this.database.db
          .transaction(async () => {
            const connection = this.database.db;
            const chatId = authority.session.voiceChatRef.voiceChatId;
            const binding = this.binding(authority, request.writeId);
            const allowed = await this.guard.assertAllowed(connection, binding);
            const prior = (await connection
              .prepare('SELECT * FROM voice_checkpoints WHERE chat_id = ? AND write_id = ?')
              .get(chatId, request.writeId)) as CheckpointRow | undefined;
            if (prior) {
              if (prior.request_json !== identity) throw new VoiceRecordConflict('ID_CONFLICT');
              return VoiceSavePluginStateResultSchema.parse(JSON.parse(prior.receipt_json));
            }
            const latest = await this.latest(chatId);
            if ((latest?.revision ?? 0) !== request.expectedRevision)
              throw new VoiceRecordConflict('REVISION_CONFLICT', latest?.revision ?? 0);
            if (
              request.throughHistorySeq > (await this.history.positions(connection, authority.session)).closedThroughSeq
            )
              throw new VoiceRecordConflict('HISTORY_INCOMPLETE');
            const revision = nextVoiceCounter(request.expectedRevision);
            const persistedAt = new Date(this.guard.now()).toISOString();
            const checkpoint = VoiceCheckpointSchema.parse({
              pluginId: authority.pluginId,
              fixedConfigHash: authority.fixedConfigHash,
              formatVersion: request.formatVersion,
              throughHistorySeq: request.throughHistorySeq,
              state: request.state,
              revision,
              persistedAt,
            });
            const receipt = VoiceSavePluginStateResultSchema.parse({
              writeId: request.writeId,
              revision,
              persistedAt,
              throughHistorySeq: request.throughHistorySeq,
            });
            if (allowed.state === 'connected') await this.guard.admit(connection, binding);
            await this.guard.assertAllowed(connection, binding);
            await connection
              .prepare('INSERT INTO voice_checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(
                chatId,
                revision,
                authority.session.sessionId,
                canonicalVoiceJson(authority.session),
                request.writeId,
                identity,
                JSON.stringify(checkpoint),
                JSON.stringify(receipt),
              );
            return receipt;
          })
          .immediate(),
    );
  }

  async load(
    input: VoiceChatRef,
    binding: Pick<VoicePluginAuthority, 'pluginId' | 'fixedConfigHash'>,
    supportedFormatVersions: readonly number[],
  ) {
    const ref = VoiceChatRefSchema.parse(input);
    if (
      !(await this.database.db
        .prepare(
          'SELECT 1 FROM instance_identity i, voice_chats c WHERE i.singleton = 1 AND i.instance_id = ? AND c.id = ?',
        )
        .get(ref.instanceId, ref.voiceChatId))
    )
      throw new VoiceRecordConflict('STATE_INCOMPATIBLE');
    const row = await this.latest(ref.voiceChatId);
    if (!row) return undefined;
    const checkpoint = VoiceCheckpointSchema.parse(JSON.parse(row.checkpoint_json));
    if (
      checkpoint.pluginId !== binding.pluginId ||
      checkpoint.fixedConfigHash !== binding.fixedConfigHash ||
      !supportedFormatVersions.includes(checkpoint.formatVersion)
    )
      throw new VoiceRecordConflict('STATE_INCOMPATIBLE');
    return checkpoint;
  }

  private async latest(chatId: string): Promise<CheckpointRow | undefined> {
    return (await this.database.db
      .prepare('SELECT * FROM voice_checkpoints WHERE chat_id = ? ORDER BY revision DESC LIMIT 1')
      .get(chatId)) as CheckpointRow | undefined;
  }
  private binding(authority: VoicePluginAuthority, writeId: string) {
    return {
      surfaceId: authority.surfaceId,
      request: {
        category: 'checkpoint' as const,
        session: authority.session,
        pluginId: authority.pluginId,
        fixedConfigHash: authority.fixedConfigHash,
        writeId,
      },
    };
  }
}
