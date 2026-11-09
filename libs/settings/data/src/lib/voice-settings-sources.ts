import { inject } from '@angular/core';
import { signalStore, withMethods } from '@ngrx/signals';
import { ApiClient, isDeviceConnection, isLocalExecution, unwrap, voiceConfigOpen } from '@pi-kit/api';
import {
  VoiceConfigOpenedSchema,
  VoiceConfigOpenSchema,
  type VoiceConfigOpen,
  type VoiceConfigSaved,
} from '@pi-kit/protocol';
import { bindVoiceSettingsSource } from './voice-settings-source';

/** Host-selected create/edit/defaults use one isolated editor and one generated management API. */
export const VoiceSettingsSources = signalStore(
  { providedIn: 'root' },
  withMethods(() => {
    const api = inject(ApiClient);
    return {
      async open(selection: VoiceConfigOpen, saved?: (result: VoiceConfigSaved) => void) {
        if (!isLocalExecution() || isDeviceConnection())
          throw new Error('Voice configuration requires the local desktop.');
        const body = VoiceConfigOpenSchema.parse(selection);
        const opened = VoiceConfigOpenedSchema.parse(await unwrap(voiceConfigOpen({ client: api.client, body })));
        return bindVoiceSettingsSource(api.client, opened, saved);
      },
    };
  }),
);
