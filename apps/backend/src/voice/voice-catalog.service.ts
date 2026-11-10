import { Injectable } from '@nestjs/common';
import { and, asc, gt, inArray } from 'drizzle-orm';
import { VOICE_CATALOG_PAGE_SIZE, VoiceCatalogPageSchema } from '@pi-kit/protocol';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { VoiceSessionRepository } from '../db/voice-session.repository';
import { voiceChats } from '../db/voice-chats.schema';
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
  ) {}

  list(after?: string) {
    const { instanceId } = this.instance;
    const projects = this.meta.listWorkspaces().map(({ cwd }) => cwd);
    // The installed profile can project validated model names. Configuration and keys stay private.
    const rows = projects.length
      ? this.database.orm
          .select({
            id: voiceChats.id,
            title: voiceChats.title,
            cwd: voiceChats.projectCwd,
            pluginId: voiceChats.pluginId,
            profileId: voiceChats.profileId,
            configSchemaVersion: voiceChats.configSchemaVersion,
            fixedConfig: voiceChats.fixedConfig,
          })
          .from(voiceChats)
          .where(and(inArray(voiceChats.projectCwd, projects), after ? gt(voiceChats.id, after) : undefined))
          .orderBy(asc(voiceChats.id))
          .limit(VOICE_CATALOG_PAGE_SIZE + 1)
          .all()
      : [];
    const chats = rows.slice(0, VOICE_CATALOG_PAGE_SIZE).map(({ id, cwd, title, fixedConfig, ...profile }) => {
      const voiceChatRef = { instanceId, voiceChatId: id };
      const validator = this.installed.get(profile.pluginId, profile.profileId, profile.configSchemaVersion)?.profile;
      const modelMetadata = validator?.modelMetadata?.(fixedConfig);
      return {
        ...profile,
        voiceChatRef,
        projectRef: { instanceId, cwd },
        title,
        status: this.sessions.status(voiceChatRef)?.state ?? 'inactive',
        profileAvailable: !!this.live.get(profile),
        ...(modelMetadata ? { modelMetadata } : {}),
        nextSessionPolicy: this.chats.getPluginPolicy(profile.pluginId),
      };
    });
    return VoiceCatalogPageSchema.parse({
      chats,
      profiles: this.installed.listProfiles(),
      paired: this.audio.isPaired(),
      ...(rows.length > VOICE_CATALOG_PAGE_SIZE ? { next: chats.at(-1)?.voiceChatRef.voiceChatId } : {}),
    });
  }
}
