import { Injectable } from '@nestjs/common';
import type { AsyncSqlite } from './async-sqlite';
import { VoiceWorkAssignmentSchema, type VoiceChatRef, type VoiceWorkAssignment } from '@pi-kit/protocol';
import { DatabaseService } from './database.service';
import type { VoicePluginAuthority } from './voice-session.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';

type WorkChat = VoiceWorkAssignment['chat'];
interface AssignmentRow {
  presentation_json: string;
  use_kind: 'selected' | 'read';
  action_kind: 'select' | 'read';
  action_at: number;
  is_current: number;
}

function assignment(row: AssignmentRow): VoiceWorkAssignment {
  return VoiceWorkAssignmentSchema.parse({
    chat: JSON.parse(row.presentation_json),
    use: row.use_kind,
    lastSuccessfulAction: { kind: row.action_kind, at: new Date(row.action_at).toISOString() },
    isCurrent: row.is_current === 1,
  });
}

@Injectable()
export class VoiceWorkAssignmentsRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly guard: VoiceSessionWriteGuard,
  ) {}

  async list(source: VoiceChatRef): Promise<VoiceWorkAssignment[]> {
    return (
      (await this.database.db
        .prepare(
          `SELECT presentation_json, use_kind, action_kind, action_at, is_current
           FROM voice_work_assignments WHERE chat_id = ?
           ORDER BY is_current DESC, action_at DESC, target_instance_id, target_thread_id`,
        )
        .all(source.voiceChatId)) as AssignmentRow[]
    ).map(assignment);
  }

  async current(source: VoiceChatRef): Promise<VoiceWorkAssignment | undefined> {
    const row = (await this.database.db
      .prepare(
        `SELECT presentation_json, use_kind, action_kind, action_at, is_current
       FROM voice_work_assignments WHERE chat_id = ? AND is_current = 1`,
      )
      .get(source.voiceChatId)) as AssignmentRow | undefined;
    return row && assignment(row);
  }

  async selectionRevision(source: VoiceChatRef): Promise<number | undefined> {
    const row = (await this.database.db
      .prepare('SELECT selection_revision FROM voice_work_assignments WHERE chat_id = ? AND is_current = 1')
      .get(source.voiceChatId)) as { selection_revision: number } | undefined;
    return row?.selection_revision;
  }

  async record(
    authority: VoicePluginAuthority,
    chat: WorkChat,
    action: 'select' | 'read',
    assertCurrent: () => void | Promise<void>,
    recorded?: (connection: AsyncSqlite) => void | Promise<void>,
  ): Promise<void> {
    const { db } = this.database;
    const source = authority.session.voiceChatRef.voiceChatId;
    const { instanceId, threadId } = chat.chatRef;
    const select = action === 'select';
    await this.database.durable(
      async () =>
        await db
          .transaction(async () => {
            await assertCurrent();
            const { session, surfaceId, pluginId, fixedConfigHash } = authority;
            await this.guard.assertAllowed(db, {
              request: { category: 'newWork', session, pluginId, fixedConfigHash },
              surfaceId,
            });
            const actionAt = this.guard.now();
            const validated = VoiceWorkAssignmentSchema.parse({
              chat,
              use: select ? 'selected' : 'read',
              lastSuccessfulAction: { kind: action, at: new Date(actionAt).toISOString() },
              isCurrent: select,
            });
            const revision = select
              ? (
                  (await db
                    .prepare(
                      'SELECT COALESCE(MAX(selection_revision), 0) + 1 AS revision FROM voice_work_assignments WHERE chat_id = ?',
                    )
                    .get(source)) as { revision: number }
                ).revision
              : 0;
            if (select) {
              await db
                .prepare('UPDATE voice_work_assignments SET is_current = 0 WHERE chat_id = ? AND is_current = 1')
                .run(source);
            }
            await db
              .prepare(
                `INSERT INTO voice_work_assignments (
             chat_id, target_instance_id, target_thread_id, presentation_json, use_kind, action_kind, action_at, is_current, selection_revision
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, target_instance_id, target_thread_id) DO UPDATE SET
             presentation_json = excluded.presentation_json,
             use_kind = CASE WHEN excluded.use_kind = 'read' THEN 'read' ELSE voice_work_assignments.use_kind END,
             action_kind = excluded.action_kind,
             action_at = MAX(voice_work_assignments.action_at, excluded.action_at),
             is_current = MAX(voice_work_assignments.is_current, excluded.is_current),
             selection_revision = MAX(voice_work_assignments.selection_revision, excluded.selection_revision)`,
              )
              .run(
                source,
                instanceId,
                threadId,
                JSON.stringify(validated.chat),
                validated.use,
                action,
                actionAt,
                Number(select),
                revision,
              );
            await recorded?.(db);
          })
          .immediate(),
    );
  }
}
