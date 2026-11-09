import { Module } from '@nestjs/common';
import { VoiceSettingsAssets } from './voice-settings-assets';
import { VoiceSettingsController } from './voice-settings.controller';

@Module({ controllers: [VoiceSettingsController], providers: [VoiceSettingsAssets], exports: [VoiceSettingsAssets] })
export class VoiceSettingsModule {}
