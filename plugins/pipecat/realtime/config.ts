import { z } from 'zod';
import type { VoiceModelMetadata, VoicePluginConfigCandidate, VoicePluginConfigValues } from '@pi-kit/protocol';
import {
  realtimeDefaultServerVad,
  realtimeMaxOutputTokens,
  realtimeModels,
  realtimeNoiseReduction,
  realtimeProfileId,
  realtimeProvider,
  realtimeSemanticEagerness,
  realtimeTranscriptionModels,
  realtimeTurnDetection,
  realtimeVoices,
} from './config-options';

const configSchemaVersion = 1;
const languageCode = z.string().regex(/^[a-z]{2}$/u);
const fixedConfig = z.strictObject({ model: z.enum(realtimeModels), credentialSlot: z.literal(realtimeProvider) });
const mutableConfig = z.strictObject({
  language: languageCode,
  voice: z.enum(realtimeVoices),
  transcriptionModel: z.enum(realtimeTranscriptionModels),
  maxOutputTokens: z.union([z.int().min(1).max(realtimeMaxOutputTokens), z.literal('inf')]),
  noiseReduction: z.enum(realtimeNoiseReduction),
  turnDetection: z.enum(realtimeTurnDetection),
  semanticVadEagerness: z.enum(realtimeSemanticEagerness),
  serverVadThreshold: z.number().min(0).max(1),
  serverVadPrefixPaddingMs: z.int().min(0),
  serverVadSilenceDurationMs: z.int().min(0),
  serverVadIdleTimeoutMs: z.int().min(5000).max(30000).nullable(),
});
const candidateSchemaId = 'PipecatRealtimeCandidate';
const canonicalSchemaId = 'PipecatRealtimeConfig';

export const realtimeCandidateSchema = z
  .strictObject({
    profileId: z.literal(realtimeProfileId),
    fixedConfig: fixedConfig.partial().optional(),
    mutableConfig: mutableConfig.partial().optional(),
  })
  .meta({ id: candidateSchemaId });

export const realtimeConfigSchema = z
  .strictObject({ profileId: z.literal(realtimeProfileId), fixedConfig, mutableConfig })
  .meta({ id: canonicalSchemaId });

export function normalizeRealtimeConfig(input: unknown, uiLanguage = 'en'): z.output<typeof realtimeConfigSchema> {
  const candidate = realtimeCandidateSchema.parse(input);
  const appLanguage = languageCode.safeParse(uiLanguage.split('-')[0]?.toLowerCase());
  return realtimeConfigSchema.parse({
    profileId: realtimeProfileId,
    fixedConfig: {
      model: candidate.fixedConfig?.model ?? realtimeModels[0],
      credentialSlot: realtimeProvider,
    },
    mutableConfig: {
      language: candidate.mutableConfig?.language ?? appLanguage.data ?? 'en',
      voice: candidate.mutableConfig?.voice ?? realtimeVoices[0],
      transcriptionModel: candidate.mutableConfig?.transcriptionModel ?? realtimeTranscriptionModels[0],
      maxOutputTokens: candidate.mutableConfig?.maxOutputTokens ?? 'inf',
      noiseReduction: candidate.mutableConfig?.noiseReduction ?? realtimeNoiseReduction[0],
      turnDetection: candidate.mutableConfig?.turnDetection ?? realtimeTurnDetection[0],
      semanticVadEagerness: candidate.mutableConfig?.semanticVadEagerness ?? realtimeSemanticEagerness[0],
      serverVadThreshold: candidate.mutableConfig?.serverVadThreshold ?? realtimeDefaultServerVad.serverVadThreshold,
      serverVadPrefixPaddingMs:
        candidate.mutableConfig?.serverVadPrefixPaddingMs ?? realtimeDefaultServerVad.serverVadPrefixPaddingMs,
      serverVadSilenceDurationMs:
        candidate.mutableConfig?.serverVadSilenceDurationMs ?? realtimeDefaultServerVad.serverVadSilenceDurationMs,
      serverVadIdleTimeoutMs:
        candidate.mutableConfig?.serverVadIdleTimeoutMs ?? realtimeDefaultServerVad.serverVadIdleTimeoutMs,
    },
  });
}

export const realtimeProfileValidator = {
  profileId: realtimeProfileId,
  configSchemaVersion,
  secretSlots: [realtimeProvider],
  requiredSecretSlots: [realtimeProvider],
  builtInDefaults: () => ({ profileId: realtimeProfileId }),
  projectDefaults(
    candidate: VoicePluginConfigCandidate,
    canonical: VoicePluginConfigValues,
  ): VoicePluginConfigCandidate {
    if (candidate.mutableConfig?.language) return canonical;
    const { language: _language, ...settings } = canonical.mutableConfig ?? {};
    return { ...canonical, mutableConfig: settings };
  },
  normalize(candidate: VoicePluginConfigCandidate, _status: unknown, context: { uiLanguage: string }) {
    return normalizeRealtimeConfig(candidate, context.uiLanguage);
  },
  canonicalSchema: realtimeConfigSchema,
  modelMetadata(values: unknown): VoiceModelMetadata | undefined {
    const saved = fixedConfig.safeParse(values);
    return saved.success ? { model: saved.data.model } : undefined;
  },
};

export const pipecatRealtimeProfile = {
  profileId: realtimeProfileId,
  configSchemaVersion,
  candidateSchemaId,
  canonicalSchemaId,
};

const candidate = { profileId: realtimeProfileId };
const canonical = normalizeRealtimeConfig(candidate);
export const pipecatRealtimeSchemas = {
  [candidateSchemaId]: realtimeCandidateSchema,
  [canonicalSchemaId]: realtimeConfigSchema,
};
export const pipecatRealtimeFixtures = [
  { name: 'realtime-sparse-candidate', schema: candidateSchemaId, valid: true, input: candidate, expected: candidate },
  { name: 'realtime-canonical-v1', schema: canonicalSchemaId, valid: true, input: canonical, expected: canonical },
  {
    name: 'realtime-rejects-inline-key',
    schema: candidateSchemaId,
    valid: false,
    input: { ...candidate, fixedConfig: { apiKey: 'fixture-key' } },
  },
  {
    name: 'realtime-rejects-live-model',
    schema: canonicalSchemaId,
    valid: false,
    input: { ...canonical, fixedConfig: { ...canonical.fixedConfig, model: 'gpt-live-1' } },
  },
];
