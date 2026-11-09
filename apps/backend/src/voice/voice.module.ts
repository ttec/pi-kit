import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import { SecretsModule } from '../secrets/secrets.module';
import { VoiceSettingsModule } from '../voice-settings/voice-settings.module';
import { PluginConfigService } from './plugin-config.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceConfigController } from './voice-config.controller';
import { VoiceConfigService } from './voice-config.service';

@Module({
  imports: [DbModule, SecretsModule, VoiceSettingsModule],
  controllers: [VoiceConfigController],
  providers: [VoicePluginRegistry, VoiceChatsService, PluginConfigService, VoiceConfigService],
  exports: [VoicePluginRegistry, VoiceChatsService],
})
export class VoiceModule {}
