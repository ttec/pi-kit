import { liveProfileValidator, pipecatLiveFixtures, pipecatLiveProfile, pipecatLiveSchemas } from './live/config';
import {
  modularProfileValidator,
  pipecatModularFixtures,
  pipecatModularProfile,
  pipecatModularSchemas,
} from './modular/config';

export const pipecatManifest = {
  pluginId: 'pipecat',
  pluginVersion: '1.0.0',
  settingsResourceId: 'pipecat-editor',
  profiles: [pipecatModularProfile, pipecatLiveProfile],
};

export const pipecatValidators = [modularProfileValidator, liveProfileValidator];

export const pipecatRegistration = {
  manifest: pipecatManifest,
  schemas: { ...pipecatModularSchemas, ...pipecatLiveSchemas },
  fixtures: [...pipecatModularFixtures, ...pipecatLiveFixtures],
};
