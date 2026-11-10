import { Injectable, OnModuleInit } from '@nestjs/common';
import { modularProfileValidator, pipecatManifest } from '../../../../plugins/pipecat/modular/config';
import editor from '../../../../plugins/pipecat/modular/editor.bundle';
import { VoiceSettingsAssets } from '../voice-settings/voice-settings-assets';
import { AudioSessionService } from './audio-session.service';
import { PipecatLiveAdapter } from './pipecat-live-adapter';
import { VoiceLivePluginRegistry } from './voice-live-plugin.service';
import { VoicePluginRegistry } from './plugin-registry';

@Injectable()
export class PipecatSettingsRegistration implements OnModuleInit {
  constructor(
    private readonly registry: VoicePluginRegistry,
    private readonly assets: VoiceSettingsAssets,
    private readonly live: VoiceLivePluginRegistry,
    private readonly audio: AudioSessionService,
  ) {}

  onModuleInit(): void {
    this.registry.register(pipecatManifest, [modularProfileValidator]);
    this.live.register({
      pluginId: pipecatManifest.pluginId,
      profileId: modularProfileValidator.profileId,
      configSchemaVersion: modularProfileValidator.configSchemaVersion,
      stateFormats: [1],
      resumeHistory: { kind: 'latest', count: 40 },
      create: (host) => new PipecatLiveAdapter(host, this.audio, modularProfileValidator.secretSlots[0]),
    });
    this.assets.register({ resourceId: pipecatManifest.settingsResourceId, ...editor });
  }
}
