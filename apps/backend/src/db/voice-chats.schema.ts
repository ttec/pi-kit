import type { VoicePluginConfigSnapshot } from '@pi-kit/protocol';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const voiceChats = sqliteTable('voice_chats', {
  id: text('id').primaryKey().notNull(),
  createId: text('create_id').notNull().unique(),
  createFingerprint: text('create_fingerprint').notNull(),
  projectCwd: text('project_cwd').notNull(),
  title: text('title').notNull(),
  createdAt: integer('created_at').notNull(),
  pluginId: text('plugin_id').notNull(),
  profileId: text('profile_id').notNull(),
  configSchemaVersion: integer('config_schema_version').notNull(),
  fixedConfig: text('fixed_config', { mode: 'json' }).$type<VoicePluginConfigSnapshot['fixedConfig']>().notNull(),
  mutableConfig: text('mutable_config', { mode: 'json' }).$type<VoicePluginConfigSnapshot['mutableConfig']>().notNull(),
  configRevision: integer('config_revision').notNull(),
  provenance: text('provenance', { mode: 'json' }).$type<VoicePluginConfigSnapshot['provenance']>().notNull(),
});
