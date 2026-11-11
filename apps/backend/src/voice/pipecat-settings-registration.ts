import { Injectable, OnModuleInit } from '@nestjs/common';
// eslint-disable-next-line @nx/enforce-module-boundaries -- The backend statically bundles this installed plugin.
import { pipecatManifest, pipecatValidators } from '../../../../plugins/pipecat/registration';
// eslint-disable-next-line @nx/enforce-module-boundaries -- The backend bundler materializes this isolated editor.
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
    this.registry.register(pipecatManifest, pipecatValidators);
    for (const profile of pipecatValidators) {
      this.live.register({
        pluginId: pipecatManifest.pluginId,
        profileId: profile.profileId,
        configSchemaVersion: profile.configSchemaVersion,
        stateFormats: [1],
        resumeHistory: { kind: 'latest', count: 40 },
        nativeWorkActions: true,
        ...(profile.profileId === 'openai-realtime' ? { unacceptedSpeechIsHistoryOnly: true as const } : {}),
        create: (host) => new PipecatLiveAdapter(host, this.audio, profile.secretSlots[0]),
      });
    }
    this.assets.register({ resourceId: pipecatManifest.settingsResourceId, ...editor });
  }
}
