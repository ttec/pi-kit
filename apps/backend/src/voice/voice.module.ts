import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import { VoiceWorkAssignmentsRepository } from '../db/voice-work-assignments.repository';
import { PeersModule } from '../peers/peers.module';
import { SecretsModule } from '../secrets/secrets.module';
import { VoiceSettingsModule } from '../voice-settings/voice-settings.module';
import { PluginConfigService } from './plugin-config.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceConfigController } from './voice-config.controller';
import { VoiceConfigService } from './voice-config.service';
import { ThreadsModule } from '../threads/threads.module';
import { HistoryController } from './history.controller';
import { HISTORY_APPLICATION_READER } from '../threads/history-reader.service';
import { VoiceHistoryReaderService } from './voice-history-reader.service';
import { VoiceHistorySource } from './voice-history-source.service';
import { VoiceSurfaceService } from './voice-surface.service';
import { VoiceLiveService } from './voice-live.service';
import { VoiceLiveController } from './voice-live.controller';
import { VoiceLivePluginRegistry } from './voice-live-plugin.service';
import { ConversationRecordsService } from './conversation-records.service';
import { AudioSessionController } from './audio-session.controller';
import { AudioSessionService } from './audio-session.service';
import { VoiceCatalogController } from './voice-catalog.controller';
import { VoiceCatalogService } from './voice-catalog.service';
import { VoiceCurrentWorkHistory } from './voice-current-work-history';
import { VoiceRoutingController } from './voice-routing.controller';
import { WorkRoutingService } from './work-routing.service';
import { PipecatSettingsRegistration } from './pipecat-settings-registration';

@Module({
  imports: [DbModule, SecretsModule, VoiceSettingsModule, ThreadsModule, PeersModule],
  controllers: [
    VoiceConfigController,
    VoiceLiveController,
    HistoryController,
    AudioSessionController,
    VoiceCatalogController,
    VoiceRoutingController,
  ],
  providers: [
    VoicePluginRegistry,
    VoiceChatsService,
    PluginConfigService,
    VoiceConfigService,
    VoiceHistoryReaderService,
    VoiceHistorySource,
    VoiceSurfaceService,
    VoiceLiveService,
    VoiceLivePluginRegistry,
    ConversationRecordsService,
    AudioSessionService,
    VoiceCatalogService,
    VoiceWorkAssignmentsRepository,
    VoiceCurrentWorkHistory,
    WorkRoutingService,
    PipecatSettingsRegistration,
    { provide: HISTORY_APPLICATION_READER, useExisting: VoiceHistoryReaderService },
  ],
  exports: [VoicePluginRegistry, VoiceChatsService, VoiceLivePluginRegistry, VoiceHistoryReaderService],
})
export class VoiceModule {}
