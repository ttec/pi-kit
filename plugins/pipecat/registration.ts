import { liveProfileValidator, pipecatLiveFixtures, pipecatLiveProfile, pipecatLiveSchemas } from './live/config';
import {
  modularProfileValidator,
  pipecatModularFixtures,
  pipecatModularProfile,
  pipecatModularSchemas,
} from './modular/config';
import {
  pipecatRealtimeFixtures,
  pipecatRealtimeProfile,
  pipecatRealtimeSchemas,
  realtimeProfileValidator,
} from './realtime/config';

export const pipecatManifest = {
  pluginId: 'pipecat',
  pluginVersion: '1.0.0',
  settingsResourceId: 'pipecat-editor',
  profiles: [pipecatModularProfile, pipecatLiveProfile, pipecatRealtimeProfile],
};

export const pipecatValidators = [modularProfileValidator, liveProfileValidator, realtimeProfileValidator];

export const pipecatRegistration = {
  manifest: pipecatManifest,
  schemas: { ...pipecatModularSchemas, ...pipecatLiveSchemas, ...pipecatRealtimeSchemas },
  fixtures: [...pipecatModularFixtures, ...pipecatLiveFixtures, ...pipecatRealtimeFixtures],
};
