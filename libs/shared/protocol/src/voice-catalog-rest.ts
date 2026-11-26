import { z } from 'zod';
import { ProjectRefSchema } from './environments';
import { VoiceChatRefSchema, VoiceGenerationSchema, VoiceIdSchema } from './voice-contract-core';
import {
  VoiceHostPreferencesSchema,
  VoicePluginIdSchema,
  VoicePluginPolicyInputSchema,
  VoicePluginPolicySchema,
} from './voice-plugin';
import { VoiceSavedChatStatusSchema } from './voice-routing';

export const VOICE_CATALOG_PAGE_SIZE = 50;

export const VoiceCatalogProfileSchema = z
  .strictObject({
    pluginId: VoicePluginIdSchema,
    profileId: VoicePluginIdSchema,
    configSchemaVersion: VoiceGenerationSchema,
    missingCredential: z.literal(true).optional(),
  })
  .meta({ id: 'VoiceCatalogProfile' });
export type VoiceCatalogProfile = z.infer<typeof VoiceCatalogProfileSchema>;

const modelMetadata = z.strictObject({
  voiceModel: VoiceIdSchema.optional(),
  model: VoiceIdSchema,
  reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']).optional(),
});
export type VoiceModelMetadata = z.infer<typeof modelMetadata>;

export const VoiceCatalogChatSchema = VoiceCatalogProfileSchema.extend({
  voiceChatRef: VoiceChatRefSchema,
  projectRef: ProjectRefSchema,
  title: VoiceIdSchema,
  status: VoiceSavedChatStatusSchema.shape.state,
  profileAvailable: z.boolean(),
  modelMetadata: modelMetadata.optional(),
  nextSessionPolicy: VoicePluginPolicySchema,
  hostPreferences: VoiceHostPreferencesSchema.optional(),
  retentionDays: VoiceHostPreferencesSchema.shape.retentionDays,
}).meta({ id: 'VoiceCatalogChat' });
export type VoiceCatalogChat = z.infer<typeof VoiceCatalogChatSchema>;

export const VoiceCatalogRequestSchema = z
  .strictObject({
    after: z.uuid().optional(),
  })
  .meta({ id: 'VoiceCatalogRequest' });

export const VoiceCatalogPageSchema = z
  .strictObject({
    chats: z.array(VoiceCatalogChatSchema).max(VOICE_CATALOG_PAGE_SIZE),
    profiles: z.array(VoiceCatalogProfileSchema).max(128),
    paired: z.boolean(),
    retentionDays: VoiceHostPreferencesSchema.shape.retentionDays,
    pluginPolicies: z.record(VoicePluginIdSchema, VoicePluginPolicySchema).optional(),
    next: z.uuid().optional(),
  })
  .meta({ id: 'VoiceCatalogPage' });

export const VoiceCatalogPreferencesSchema = z
  .discriminatedUnion('scope', [
    z.strictObject({
      scope: z.literal('defaults'),
      retentionDays: VoiceHostPreferencesSchema.shape.retentionDays.unwrap(),
    }),
    z.strictObject({ scope: z.literal('plugin'), pluginId: VoicePluginIdSchema, policy: VoicePluginPolicyInputSchema }),
    z.strictObject({
      scope: z.literal('chat'),
      voiceChatRef: VoiceChatRefSchema,
      preferences: VoiceHostPreferencesSchema,
    }),
  ])
  .meta({ id: 'VoiceCatalogPreferences' });
