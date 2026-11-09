import { Injectable } from '@nestjs/common';
import type { VoicePluginConfigSnapshot } from '@pi-kit/protocol';
import { and, eq } from 'drizzle-orm';
import { DatabaseService } from './database.service';
import { voiceChats } from './voice-chats.schema';

const visible = {
  id: voiceChats.id,
  projectCwd: voiceChats.projectCwd,
  title: voiceChats.title,
  createdAt: voiceChats.createdAt,
};
const config = {
  pluginId: voiceChats.pluginId,
  profileId: voiceChats.profileId,
  configSchemaVersion: voiceChats.configSchemaVersion,
  fixedConfig: voiceChats.fixedConfig,
  mutableConfig: voiceChats.mutableConfig,
  configRevision: voiceChats.configRevision,
  provenance: voiceChats.provenance,
};

@Injectable()
export class VoiceChatsRepository {
  constructor(private readonly database: DatabaseService) {}

  create(input: typeof voiceChats.$inferInsert) {
    return this.database.durable(() =>
      this.database.orm.transaction(
        (tx) => {
          const inserted = tx
            .insert(voiceChats)
            .values(input)
            .onConflictDoNothing({ target: voiceChats.createId })
            .returning(visible)
            .get();
          if (inserted) return { kind: 'created', row: inserted } as const;

          const existing = tx
            .select({ ...visible, createFingerprint: voiceChats.createFingerprint })
            .from(voiceChats)
            .where(eq(voiceChats.createId, input.createId))
            .get();
          if (!existing || existing.createFingerprint !== input.createFingerprint)
            return { kind: 'idConflict' } as const;
          const { id, projectCwd, title, createdAt } = existing;
          return { kind: 'replayed', row: { id, projectCwd, title, createdAt } } as const;
        },
        { behavior: 'immediate' },
      ),
    );
  }

  get(id: string) {
    return this.database.orm.select(visible).from(voiceChats).where(eq(voiceChats.id, id)).get();
  }

  getConfig(id: string) {
    return this.database.orm.select(config).from(voiceChats).where(eq(voiceChats.id, id)).get();
  }

  updateConfig(
    id: string,
    expectedRevision: number,
    next: Pick<VoicePluginConfigSnapshot, 'mutableConfig' | 'configRevision'>,
  ): boolean {
    const { mutableConfig, configRevision } = next;
    return this.database.durable(
      () =>
        this.database.orm
          .update(voiceChats)
          .set({ mutableConfig, configRevision })
          .where(and(eq(voiceChats.id, id), eq(voiceChats.configRevision, expectedRevision)))
          .run().changes === 1,
    );
  }
}
