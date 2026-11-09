import { z } from 'zod';
import {
  VoiceAudioNegotiationSchema,
  VoiceSidecarPairingHandshakeSchema,
  VoiceSidecarPlaybackEpochReadySchema,
} from './voice-audio';
import { SessionRefSchema } from './voice-contract-core';
import { VoiceSurfaceOpenedSchema } from './voice-live-rest';

export const VOICE_AUDIO_API_PATH = '/api/voice-audio';
export const VOICE_AUDIO_STREAM_PATH = `${VOICE_AUDIO_API_PATH}/stream`;

const scope = { handle: VoiceSurfaceOpenedSchema.shape.handle, session: SessionRefSchema };
export const VOICE_AUDIO_REST_MAX_BYTES = 4096;

export const VoiceAudioPairRequestSchema = z
  .strictObject({
    endpoint: z
      .string()
      .regex(
        /^ws:\/\/127\.0\.0\.1:(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])\/control(?![\s\S])/,
      ),
    processStartId: VoiceSidecarPairingHandshakeSchema.shape.processStartId,
    code: VoiceSidecarPairingHandshakeSchema.shape.code,
  })
  .meta({ id: 'VoiceAudioPairRequest' });

export const VoiceAudioGrantRequestSchema = z
  .strictObject({ ...scope, negotiation: VoiceAudioNegotiationSchema })
  .meta({ id: 'VoiceAudioGrantRequest' });

export const VoiceAudioInterruptRequestSchema = z
  .strictObject({ ...scope, connectionId: z.uuid() })
  .meta({ id: 'VoiceAudioInterruptRequest' });

export const VoiceAudioInterruptResultSchema = z
  .strictObject({ streamEpoch: VoiceSidecarPlaybackEpochReadySchema.shape.streamEpoch })
  .meta({ id: 'VoiceAudioInterruptResult' });
