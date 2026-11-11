import { z } from 'zod';
import type { VoiceModelMetadata, VoicePluginConfigCandidate, VoicePluginConfigValues } from '@pi-kit/protocol';
import { modularLanguages, modularModels, modularProvider, modularVoices } from './config-options';

const profileId = 'modular';
const configSchemaVersion = 1;
const service = z.literal(modularProvider);
const credentialSlot = z.literal(modularProvider);
const providerFields = { service, credentialSlot };
const fixedConfig = z.strictObject({
  stt: z.strictObject({ ...providerFields, model: z.enum(modularModels.stt) }),
  llm: z.strictObject({ ...providerFields, model: z.enum(modularModels.llm) }),
  tts: z.strictObject({ ...providerFields, model: z.enum(modularModels.tts) }),
});
const mutableConfig = z.strictObject({
  language: z.enum(modularLanguages),
  voice: z.enum(modularVoices),
});

export const modularCandidateSchema = z
  .strictObject({
    profileId: z.literal(profileId),
    fixedConfig: z
      .strictObject({
        stt: fixedConfig.shape.stt.partial().optional(),
        llm: fixedConfig.shape.llm.partial().optional(),
        tts: fixedConfig.shape.tts.partial().optional(),
      })
      .optional(),
    mutableConfig: mutableConfig.partial().optional(),
  })
  .meta({ id: 'PipecatModularCandidate' });

export const modularConfigSchema = z
  .strictObject({
    profileId: z.literal(profileId),
    fixedConfig,
    mutableConfig,
  })
  .meta({ id: 'PipecatModularConfig' });

export function normalizeModularConfig(input: unknown, uiLanguage = 'en'): z.infer<typeof modularConfigSchema> {
  const candidate = modularCandidateSchema.parse(input);
  const fixed = candidate.fixedConfig;
  const fallbackLanguage = mutableConfig.shape.language.safeParse(uiLanguage);
  const provider = { service: modularProvider, credentialSlot: modularProvider } as const;
  return {
    profileId,
    fixedConfig: {
      stt: { ...provider, model: fixed?.stt?.model ?? modularModels.stt[0] },
      llm: { ...provider, model: fixed?.llm?.model ?? modularModels.llm[0] },
      tts: { ...provider, model: fixed?.tts?.model ?? modularModels.tts[0] },
    },
    mutableConfig: {
      language: candidate.mutableConfig?.language ?? fallbackLanguage.data ?? modularLanguages[0],
      voice: candidate.mutableConfig?.voice ?? modularVoices[0],
    },
  };
}

export const modularProfileValidator = {
  profileId,
  configSchemaVersion,
  secretSlots: [modularProvider],
  requiredSecretSlots: [modularProvider],
  builtInDefaults: () => ({ profileId: profileId }),
  projectDefaults(
    candidate: VoicePluginConfigCandidate,
    canonical: VoicePluginConfigValues,
  ): VoicePluginConfigCandidate {
    if (candidate.mutableConfig?.language) return canonical;
    const voice = candidate.mutableConfig?.voice;
    return { ...canonical, mutableConfig: voice ? { voice } : {} };
  },
  normalize(candidate: VoicePluginConfigCandidate, _status: unknown, context: { uiLanguage: string }) {
    return normalizeModularConfig(candidate, context.uiLanguage);
  },
  canonicalSchema: modularConfigSchema,
  modelMetadata(values: unknown): VoiceModelMetadata | undefined {
    const saved = fixedConfig.safeParse(values);
    if (!saved.success) return undefined;
    const { model } = saved.data.llm;
    return { model, reasoningEffort: model === 'gpt-6-luna' ? 'none' : undefined };
  },
};

const candidateSchemaId = 'PipecatModularCandidate';
const canonicalSchemaId = 'PipecatModularConfig';

export const pipecatModularProfile = { profileId, configSchemaVersion, candidateSchemaId, canonicalSchemaId };

const defaultCandidate = { profileId };
const defaultConfig = normalizeModularConfig(defaultCandidate);

export const pipecatModularSchemas = {
  [candidateSchemaId]: modularCandidateSchema,
  [canonicalSchemaId]: modularConfigSchema,
};
export const pipecatModularFixtures = [
  {
    name: 'modular-sparse-candidate',
    schema: candidateSchemaId,
    valid: true,
    input: defaultCandidate,
    expected: defaultCandidate,
  },
  {
    name: 'modular-canonical-v1',
    schema: canonicalSchemaId,
    valid: true,
    input: defaultConfig,
    expected: defaultConfig,
  },
  { name: 'modular-canonical-requires-fixed-models', schema: canonicalSchemaId, valid: false, input: { profileId } },
  {
    name: 'modular-candidate-rejects-inline-key',
    schema: candidateSchemaId,
    valid: false,
    input: { profileId, fixedConfig: { stt: { apiKey: 'fixture-key' } } },
  },
];
