import { Injectable } from '@nestjs/common';
import { VOICE_CATALOG_PAGE_SIZE, VoiceCatalogPageSchema } from '@pi-kit/protocol';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { PluginConfigRepository } from '../db/plugin-config.repository';
import { defaultsKey } from './plugin-config.service';
import { MetaRepository } from '../db/meta.repository';
import { VoiceSessionRepository } from '../db/voice-session.repository';
import { AudioSessionService } from './audio-session.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceLivePluginRegistry } from './voice-live-plugin.service';

@Injectable()
export class VoiceCatalogService {
  constructor(
    private readonly database: DatabaseService,
    private readonly instance: InstanceRepository,
    private readonly meta: MetaRepository,
    private readonly sessions: VoiceSessionRepository,
    private readonly chats: VoiceChatsService,
    private readonly installed: VoicePluginRegistry,
    private readonly live: VoiceLivePluginRegistry,
    private readonly audio: AudioSessionService,
    private readonly configurations: PluginConfigRepository,
  ) {}

  async list(after?: string) {
    const { instanceId } = this.instance;
    const rows = await this.database.db
      .prepare(
        `SELECT c.id, c.title, c.project_cwd AS cwd,
      c.plugin_id AS pluginId, c.profile_id AS profileId, c.config_schema_version AS configSchemaVersion,
      c.fixed_config AS fixedConfig FROM voice_chats c
      JOIN workspaces w ON w.cwd = c.project_cwd COLLATE BINARY AND w.forgotten = 0
      WHERE c.id > ? ORDER BY c.id LIMIT ?`,
      )
      .all<{
        id: string;
        title: string;
        cwd: string;
        pluginId: string;
        profileId: string;
        configSchemaVersion: number;
        fixedConfig: string;
      }>(after ?? '', VOICE_CATALOG_PAGE_SIZE + 1);
    const retentionDays = await this.chats.getRetentionDays();
    const profiles = await Promise.all(
      this.installed.listProfiles().map(async (profile) => {
        const registration = this.installed.get(profile.pluginId, profile.profileId, profile.configSchemaVersion);
        const references = await this.configurations.getReferences(defaultsKey(profile));
        const missing = registration?.profile.requiredSecretSlots?.some((slot) => !references[slot]);
        return { ...profile, ...(missing ? { missingCredential: true as const } : {}) };
      }),
    );
    const chats = await Promise.all(
      rows.slice(0, VOICE_CATALOG_PAGE_SIZE).map(async ({ id, cwd, title, fixedConfig, ...profile }) => {
        const voiceChatRef = { instanceId, voiceChatId: id };
        const hostPreferences = await this.chats.getHostPreferences(voiceChatRef);
        const validator = this.installed.get(profile.pluginId, profile.profileId, profile.configSchemaVersion)?.profile;
        const modelMetadata = validator?.modelMetadata?.(JSON.parse(fixedConfig));
        return {
          ...profile,
          voiceChatRef,
          projectRef: { instanceId, cwd },
          title,
          status: (await this.sessions.status(voiceChatRef))?.state ?? 'inactive',
          profileAvailable: !!this.live.get(profile),
          ...(modelMetadata ? { modelMetadata } : {}),
          nextSessionPolicy: await this.chats.nextSessionPolicy(voiceChatRef, profile.pluginId),
          hostPreferences,
          retentionDays: hostPreferences.retentionDays ?? retentionDays,
        };
      }),
    );
    return VoiceCatalogPageSchema.parse({
      chats,
      profiles,
      retentionDays,
      pluginPolicies: Object.fromEntries(
        await Promise.all(
          [...new Set(profiles.map(({ pluginId }) => pluginId))].map(async (id) => [
            id,
            await this.chats.getPluginPolicy(id),
          ]),
        ),
      ),
      paired: this.audio.isPaired(),
      ...(rows.length > VOICE_CATALOG_PAGE_SIZE ? { next: chats.at(-1)?.voiceChatRef.voiceChatId } : {}),
    });
  }
}
