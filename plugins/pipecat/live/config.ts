import { z } from 'zod';
import type { VoiceModelMetadata, VoicePluginConfigCandidate, VoicePluginConfigValues } from '@pi-kit/protocol';
import {
  liveBackendModels,
  liveLanguages,
  liveModel,
  liveProfileId,
  liveProvider,
  liveVoicesByLanguage,
} from './config-options';

const configSchemaVersion = 1;
const fixedConfig = z.strictObject({
  model: z.literal(liveModel),
  delegation: z.literal('client'),
  backendModel: z.enum(liveBackendModels),
  credentialSlot: z.literal(liveProvider),
});
const mutableCandidate = z.strictObject({
  language: z.enum(liveLanguages).optional(),
  voice: z.enum(liveLanguages.flatMap((language) => liveVoicesByLanguage[language])).optional(),
});
const mutableConfig = z.union(
  liveLanguages.map((language) =>
    z.strictObject({ language: z.literal(language), voice: z.enum(liveVoicesByLanguage[language]) }),
  ),
);

export const liveCandidateSchema = z
  .strictObject({
    profileId: z.literal(liveProfileId),
    fixedConfig: fixedConfig.partial().optional(),
    mutableConfig: mutableCandidate.optional(),
  })
  .meta({ id: 'PipecatLiveCandidate' });

export const liveConfigSchema = z
  .strictObject({ profileId: z.literal(liveProfileId), fixedConfig, mutableConfig })
  .meta({ id: 'PipecatLiveConfig' });

export function normalizeLiveConfig(input: unknown, uiLanguage = 'en'): z.output<typeof liveConfigSchema> {
  const candidate = liveCandidateSchema.parse(input);
  const fallbackLanguage = mutableCandidate.shape.language.safeParse(uiLanguage);
  const language = candidate.mutableConfig?.language ?? fallbackLanguage.data ?? 'en';
  const supportedVoices: readonly string[] = liveVoicesByLanguage[language];
  const preferred = candidate.mutableConfig?.voice;
  const voice =
    preferred && (candidate.mutableConfig?.language || supportedVoices.includes(preferred))
      ? preferred
      : supportedVoices[0];
  return liveConfigSchema.parse({
    profileId: liveProfileId,
    fixedConfig: {
      model: liveModel,
      delegation: 'client',
      backendModel: candidate.fixedConfig?.backendModel ?? liveBackendModels[0],
      credentialSlot: liveProvider,
    },
    mutableConfig: { language, voice },
  });
}

export const liveProfileValidator = {
  profileId: liveProfileId,
  configSchemaVersion,
  secretSlots: [liveProvider],
  requiredSecretSlots: [liveProvider],
  builtInDefaults: () => ({ profileId: liveProfileId }),
  projectDefaults(
    candidate: VoicePluginConfigCandidate,
    canonical: VoicePluginConfigValues,
  ): VoicePluginConfigCandidate {
    if (candidate.mutableConfig?.language) return canonical;
    const voice = candidate.mutableConfig?.voice;
    return { ...canonical, mutableConfig: voice ? { voice } : {} };
  },
  normalize(candidate: VoicePluginConfigCandidate, _status: unknown, context: { uiLanguage: string }) {
    return normalizeLiveConfig(candidate, context.uiLanguage);
  },
  canonicalSchema: liveConfigSchema,
  modelMetadata(values: unknown): VoiceModelMetadata | undefined {
    const saved = fixedConfig.safeParse(values);
    if (!saved.success) return undefined;
    const { model: voiceModel, backendModel: model } = saved.data;
    return { voiceModel, model, reasoningEffort: model === 'gpt-6-luna' ? 'none' : undefined };
  },
};
const candidateSchemaId = 'PipecatLiveCandidate';
const canonicalSchemaId = 'PipecatLiveConfig';
export const pipecatLiveProfile = {
  profileId: liveProfileId,
  configSchemaVersion,
  candidateSchemaId,
  canonicalSchemaId,
};

const defaultCandidate = { profileId: liveProfileId };
const defaultConfig = normalizeLiveConfig(defaultCandidate);
export const pipecatLiveSchemas = { [candidateSchemaId]: liveCandidateSchema, [canonicalSchemaId]: liveConfigSchema };
export const pipecatLiveFixtures = [
  {
    name: 'live-sparse-candidate',
    schema: candidateSchemaId,
    valid: true,
    input: defaultCandidate,
    expected: defaultCandidate,
  },
  { name: 'live-canonical-v1', schema: canonicalSchemaId, valid: true, input: defaultConfig, expected: defaultConfig },
  {
    name: 'live-canonical-documented-german-voice',
    schema: canonicalSchemaId,
    valid: true,
    input: { ...defaultConfig, mutableConfig: { language: 'de', voice: 'juni' } },
    expected: { ...defaultConfig, mutableConfig: { language: 'de', voice: 'juni' } },
  },
  {
    name: 'live-canonical-rejects-provider-substitution',
    schema: canonicalSchemaId,
    valid: false,
    input: { ...defaultConfig, fixedConfig: { ...defaultConfig.fixedConfig, model: 'gpt-realtime' } },
  },
  {
    name: 'live-canonical-rejects-voice-language-mismatch',
    schema: canonicalSchemaId,
    valid: false,
    input: { ...defaultConfig, mutableConfig: { language: 'de', voice: 'marin' } },
  },
  {
    name: 'live-candidate-rejects-inline-key',
    schema: candidateSchemaId,
    valid: false,
    input: { ...defaultCandidate, fixedConfig: { apiKey: 'fixture-key' } },
  },
];
