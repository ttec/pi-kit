import { Injectable } from '@nestjs/common';
import { VoicePluginConfigSnapshotSchema, type VoicePluginConfigSnapshot } from '@pi-kit/protocol';
import { DatabaseService } from './database.service';
import { voiceChats } from './voice-chats.schema';
import { completeVoiceConfigCommit, type VoiceConfigCommit } from './plugin-config.repository';

const visible = 'id, project_cwd AS projectCwd, title, created_at AS createdAt';
interface VisibleChat {
  id: string;
  projectCwd: string;
  title: string;
  createdAt: number;
}

@Injectable()
export class VoiceChatsRepository {
  constructor(private readonly database: DatabaseService) {}

  async create(input: typeof voiceChats.$inferInsert, commit?: VoiceConfigCommit) {
    return await this.database.durable(() =>
      this.database.db
        .transaction(async () => {
          const inserted = await this.database.db
            .prepare(
              `INSERT INTO voice_chats
        (id, create_id, create_fingerprint, project_cwd, title, created_at, plugin_id, profile_id,
         config_schema_version, fixed_config, mutable_config, config_revision, provenance)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(create_id) DO NOTHING RETURNING ${visible}`,
            )
            .get<VisibleChat>(
              input.id,
              input.createId,
              input.createFingerprint,
              input.projectCwd,
              input.title,
              input.createdAt,
              input.pluginId,
              input.profileId,
              input.configSchemaVersion,
              JSON.stringify(input.fixedConfig),
              JSON.stringify(input.mutableConfig),
              input.configRevision,
              JSON.stringify(input.provenance),
            );
          if (inserted) {
            if (commit) await completeVoiceConfigCommit(this.database.db, commit, inserted.id);
            return { kind: 'created', row: inserted } as const;
          }
          // Credential-bearing creates replay only through their original operation journal.
          if (commit) return { kind: 'idConflict' } as const;
          const existing = await this.database.db
            .prepare(
              `SELECT ${visible}, create_fingerprint AS createFingerprint
        FROM voice_chats WHERE create_id = ?`,
            )
            .get<VisibleChat & { createFingerprint: string }>(input.createId);
          if (!existing || existing.createFingerprint !== input.createFingerprint)
            return { kind: 'idConflict' } as const;
          const { id, projectCwd, title, createdAt } = existing;
          return { kind: 'replayed', row: { id, projectCwd, title, createdAt } } as const;
        })
        .immediate(),
    );
  }

  async list(projectCwd?: string) {
    return await this.database.db
      .prepare(`SELECT ${visible} FROM voice_chats${projectCwd === undefined ? '' : ' WHERE project_cwd = ?'}`)
      .all<VisibleChat>(...(projectCwd === undefined ? [] : [projectCwd]));
  }
  async get(id: string) {
    return await this.database.db.prepare(`SELECT ${visible} FROM voice_chats WHERE id = ?`).get<VisibleChat>(id);
  }
  async getConfig(id: string) {
    const row = await this.database.db
      .prepare(
        `SELECT plugin_id AS pluginId, profile_id AS profileId,
      config_schema_version AS configSchemaVersion, fixed_config, mutable_config, config_revision AS configRevision,
      provenance FROM voice_chats WHERE id = ?`,
      )
      .get<{
        pluginId: string;
        profileId: string;
        configSchemaVersion: number;
        fixed_config: string;
        mutable_config: string;
        configRevision: number;
        provenance: string;
      }>(id);
    if (!row) return undefined;
    const { fixed_config, mutable_config, provenance, ...identity } = row;
    return VoicePluginConfigSnapshotSchema.parse({
      ...identity,
      fixedConfig: JSON.parse(fixed_config),
      mutableConfig: JSON.parse(mutable_config),
      provenance: JSON.parse(provenance),
    });
  }
  async updateConfig(
    id: string,
    expectedRevision: number,
    next: Pick<VoicePluginConfigSnapshot, 'mutableConfig' | 'configRevision'>,
    commit?: VoiceConfigCommit,
  ): Promise<boolean> {
    return await this.database.durable(() =>
      this.database.db
        .transaction(async () => {
          const result = await this.database.db
            .prepare(
              `UPDATE voice_chats SET mutable_config = ?, config_revision = ?
        WHERE id = ? AND config_revision = ?`,
            )
            .run(JSON.stringify(next.mutableConfig), next.configRevision, id, expectedRevision);
          if (result.changes === 1 && commit) await completeVoiceConfigCommit(this.database.db, commit, id);
          return result.changes === 1;
        })
        .immediate(),
    );
  }
}
