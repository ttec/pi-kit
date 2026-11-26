import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VOICE_CONTROL_MAX_BYTES } from '@pi-kit/protocol';
import { AsyncSqlite } from '../db/async-sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { DatabaseService, DB_FILE, schemaHash } from '../db/database.service';
import { DatabaseEncryptionMigrationError } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { VoiceChatsRepository } from '../db/voice-chats.repository';
import { VoiceChatsService } from './voice-chats.service';

const config = {
  pluginId: 'uninstalled-plugin',
  profileId: 'modular',
  configSchemaVersion: 1,
  provenance: { pluginVersion: '1.0.0', templateId: 'my-template' },
  fixedConfig: { speech: { provider: 'tts', model: 'fixed-model' }, options: [1, 2] },
  mutableConfig: { voice: 'initial-voice', locale: 'en' },
};
const cwd = '/Owner/Exact Path';
const migration = '0006_voice_chats.sql';
const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pk-voice-chats-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function open(dir: string) {
  const database = await DatabaseService.create({ dataDir: dir });
  cleanup.push(async () => await database.onApplicationShutdown());
  return database;
}

async function setup(database?: DatabaseService) {
  database ??= await open(scratch());
  const instance = new InstanceRepository(database);
  const repository = new VoiceChatsRepository(database);
  const service = new VoiceChatsService(repository, instance, new MetaRepository(database));
  const input = {
    createId: randomUUID(),
    projectRef: { instanceId: instance.instanceId, cwd },
    title: 'First voice chat',
    config,
  };
  return { repository, service, input };
}

it('persists one chat per createId across connections, restarts and later edits', async () => {
  const dir = scratch();
  const first = await open(dir);
  const { service, input } = await setup(first);
  expect(await first.db.prepare('SELECT name FROM schema_migrations WHERE name = ?').get(migration)).toBeDefined();
  const result = await service.create(input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const chat = result.chat;
  const { voiceChatRef } = chat;
  expect(chat).toEqual({
    voiceChatRef,
    projectRef: input.projectRef,
    title: input.title,
    createdAt: expect.any(Number),
  });

  const second = (await setup(await open(dir))).service;
  expect(await second.get(voiceChatRef)).toEqual(chat);
  expect(await second.getConfig(voiceChatRef)).toEqual({ ...config, configRevision: 0 });
  expect(
    (
      await second.updateConfig({
        voiceChatRef,
        expectedRevision: 0,
        config: { ...config, mutableConfig: { voice: 'new-voice' } },
      })
    ).kind,
  ).toBe('updated');
  await first.onApplicationShutdown();

  const reopened = (await setup(await open(dir))).service;
  expect(
    await reopened.create({
      ...input,
      config: {
        ...config,
        fixedConfig: { options: [1, 2], speech: { model: 'fixed-model', provider: 'tts' } },
        mutableConfig: { locale: 'en', voice: 'initial-voice' },
      },
    }),
  ).toEqual({ kind: 'replayed', chat });
  expect(await reopened.create({ ...input, title: 'Other title' })).toEqual({ kind: 'idConflict' });
  expect(await reopened.create({ ...input, projectRef: { ...input.projectRef, cwd: '/other' } })).toEqual({
    kind: 'idConflict',
  });
  expect(await reopened.create({ ...input, config: { ...config, mutableConfig: { voice: 'new-voice' } } })).toEqual({
    kind: 'idConflict',
  });
  expect(await reopened.getConfig(voiceChatRef)).toEqual({
    ...config,
    configRevision: 1,
    mutableConfig: { voice: 'new-voice' },
  });
  expect(first.db.open).toBe(false);
});

it('guards the full fixed binding and only changes mutable configuration at the expected revision', async () => {
  const { service, input } = await setup();
  const result = await service.create(input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const { voiceChatRef } = result.chat;
  for (const change of [
    { pluginId: 'other-plugin' },
    { profileId: 'other-profile' },
    { configSchemaVersion: 2 },
    { fixedConfig: { ...config.fixedConfig, options: [2, 1] } },
    { fixedConfig: { ...config.fixedConfig, speech: { provider: 'tts', model: 'new-default' } } },
    { fixedConfig: {} },
  ]) {
    expect(await service.updateConfig({ voiceChatRef, expectedRevision: 0, config: { ...config, ...change } })).toEqual(
      {
        kind: 'bindingConflict',
      },
    );
  }
  const updated = { ...config, mutableConfig: { voice: 'replacement' } };
  expect(
    await service.updateConfig({
      voiceChatRef,
      expectedRevision: 0,
      config: { ...updated, provenance: { pluginVersion: '2.0.0' } },
    }),
  ).toEqual({ kind: 'updated', config: { ...updated, configRevision: 1 } });
  expect(await service.updateConfig({ voiceChatRef, expectedRevision: 0, config })).toEqual({
    kind: 'revisionConflict',
    currentRevision: 1,
  });
  expect(await service.getConfig(voiceChatRef)).toEqual({ ...updated, configRevision: 1 });
});

it('does not overwrite another connection that edits between the read and the write', async () => {
  const dir = scratch();
  const first = await setup(await open(dir));
  const second = await setup(await open(dir));
  const result = await first.service.create(first.input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const { voiceChatRef } = result.chat;
  const winner = { ...config, mutableConfig: { voice: 'winner' } };
  const update = first.repository.updateConfig.bind(first.repository);
  vi.spyOn(first.repository, 'updateConfig').mockImplementationOnce(async (...args) => {
    expect((await second.service.updateConfig({ voiceChatRef, expectedRevision: 0, config: winner })).kind).toBe(
      'updated',
    );
    return await update(...args);
  });
  expect(await first.service.updateConfig({ voiceChatRef, expectedRevision: 0, config })).toEqual({
    kind: 'revisionConflict',
    currentRevision: 1,
  });
  expect(await first.service.getConfig(voiceChatRef)).toEqual({ ...winner, configRevision: 1 });
});

it('reserves room for the revision at the configuration size limit', async () => {
  const { service, input } = await setup();
  const snapshot = { ...config, fixedConfig: { padded: '' } };
  const overhead = Buffer.byteLength(JSON.stringify({ ...snapshot, configRevision: Number.MAX_SAFE_INTEGER }));
  const limit = {
    ...snapshot,
    fixedConfig: { padded: 'x'.repeat(VOICE_CONTROL_MAX_BYTES - overhead) },
  };
  await expect(
    async () =>
      await service.create({ ...input, config: { ...limit, fixedConfig: { padded: limit.fixedConfig.padded + 'x' } } }),
  ).rejects.toThrow();
  const result = await service.create({ ...input, config: limit });
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const { voiceChatRef } = result.chat;
  await expect(
    async () =>
      await service.updateConfig({
        voiceChatRef,
        expectedRevision: 0,
        config: { ...limit, mutableConfig: { ...limit.mutableConfig, locale: limit.mutableConfig.locale + 'x' } },
      }),
  ).rejects.toThrow();
  for (let revision = 0; revision < 10; revision++) {
    expect((await service.updateConfig({ voiceChatRef, expectedRevision: revision, config: limit })).kind).toBe(
      'updated',
    );
  }
  expect(await service.getConfig(voiceChatRef)).toEqual({ ...limit, configRevision: 10 });
});

it('validates canonical shape, and scopes operations to the owning backend', async () => {
  const { service, input } = await setup();
  const foreign = randomUUID();
  await expect(
    async () => await service.create({ ...input, projectRef: { instanceId: foreign, cwd } }),
  ).rejects.toThrow();
  await expect(
    async () => await service.create({ ...input, config: { ...config, configRevision: 4 } as typeof config }),
  ).rejects.toThrow();
  await expect(
    async () =>
      await service.create({ ...input, config: { ...config, fixedConfig: undefined } as unknown as typeof config }),
  ).rejects.toThrow();
  const result = await service.create(input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const foreignRef = { ...result.chat.voiceChatRef, instanceId: foreign };
  expect(await service.get(foreignRef)).toBeUndefined();
  expect(await service.getConfig(foreignRef)).toBeUndefined();
  expect(await service.updateConfig({ voiceChatRef: foreignRef, expectedRevision: 0, config })).toEqual({
    kind: 'notFound',
  });
});

it('persists validated host policy by plugin independently of the chat snapshot', async () => {
  const dir = scratch();
  const { service } = await setup(await open(dir));
  const custom = { inactivitySeconds: 180, countdownSeconds: 45 };
  expect(await service.getPluginPolicy(config.pluginId)).toEqual({ inactivitySeconds: 120, countdownSeconds: 30 });
  expect(await service.setPluginPolicy(config.pluginId, custom)).toEqual(custom);
  await expect(async () => await service.setPluginPolicy(config.pluginId, { inactivitySeconds: 5 })).rejects.toThrow();
  const reopened = (await setup(await open(dir))).service;
  expect(await reopened.getPluginPolicy(config.pluginId)).toEqual(custom);
  expect(await reopened.getPluginPolicy('other-plugin')).toEqual({ inactivitySeconds: 120, countdownSeconds: 30 });
});

it('inherits host defaults and resolves per-chat timing and retention overrides', async () => {
  const dir = scratch();
  const { service, input } = await setup(await open(dir));
  const result = await service.create(input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const ref = result.chat.voiceChatRef;
  await service.setRetentionDays(12);
  await service.setPluginPolicy(config.pluginId, { inactivitySeconds: 180, countdownSeconds: 45 });
  expect(await service.nextSessionPolicy(ref, config.pluginId)).toEqual({
    inactivitySeconds: 180,
    countdownSeconds: 45,
  });
  expect(await service.setHostPreferences(ref, { inactivity: 'off', retentionDays: 2 })).toBe(true);
  const reopened = (await setup(await open(dir))).service;
  expect(await reopened.getRetentionDays()).toBe(12);
  expect(await reopened.getHostPreferences(ref)).toEqual({ inactivity: 'off', retentionDays: 2 });
  expect(await reopened.nextSessionPolicy(ref, config.pluginId)).toMatchObject({ inactivityDisabled: true });
  await reopened.setHostPreferences(ref, { countdownSeconds: 20 });
  expect(await reopened.nextSessionPolicy(ref, config.pluginId)).toEqual({
    inactivitySeconds: 180,
    countdownSeconds: 20,
  });
});

async function existingDatabase(dir: string) {
  const db = await AsyncSqlite.open(join(dir, DB_FILE));
  cleanup.push(() => db.close());
  await db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, sha256 TEXT)');
  const source = join(import.meta.dirname, '../db/migrations');
  for (const name of readdirSync(source)
    .filter((name) => /^000[1-5]_.*\.sql$/.test(name))
    .sort()) {
    const sql = readFileSync(join(source, name), 'utf8');
    await db.exec(sql);
    await db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(name, 1, schemaHash(sql));
  }
  const session = join(dir, 'kept.jsonl');
  const history = '{"type":"session","id":"existing-work"}\n';
  writeFileSync(session, history);
  await db
    .prepare('INSERT INTO threads (id, session_path, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('existing-work', session, cwd, 1, 2);
  await db.prepare('INSERT INTO workspaces (cwd, name, last_opened_at) VALUES (?, ?, ?)').run(cwd, 'Project', 3);
  await db
    .prepare("INSERT INTO settings (key, value_json) VALUES ('theme', ?), ('credentialDates', ?)")
    .run('"dark"', '{}');
  await db
    .prepare("INSERT INTO thread_events (thread_id, event_json, type) VALUES ('existing-work', '{}', 'test')")
    .run();
  return { db, session, history };
}

async function workData(db: AsyncSqlite) {
  return Promise.all(
    ['threads', 'workspaces', 'settings', 'thread_events'].map((table) => db.prepare('SELECT * FROM ' + table).all()),
  );
}

it('refuses an encrypted original without changing its database or saved sessions', async () => {
  const dir = scratch();
  const original = Buffer.from('opaque encrypted original database fixture');
  writeFileSync(join(dir, DB_FILE), original);
  const session = join(dir, 'kept.jsonl');
  writeFileSync(session, 'kept session history');
  await expect(DatabaseService.create({ dataDir: dir })).rejects.toBeInstanceOf(DatabaseEncryptionMigrationError);
  expect(readFileSync(join(dir, DB_FILE))).toEqual(original);
  expect(readFileSync(session, 'utf8')).toBe('kept session history');
});

it('upgrades a plain 0005 profile while preserving existing work data and saved Voice configuration', async () => {
  const dir = scratch();
  const { db, session, history } = await existingDatabase(dir);
  const before = await workData(db);
  await db.close();
  const database = await open(dir);
  const { service, input } = await setup(database);
  const result = await service.create(input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  expect(await workData(database.db)).toEqual(before);
  expect(readFileSync(session, 'utf8')).toBe(history);
  const policy = await service.setPluginPolicy(config.pluginId, { inactivitySeconds: 180 });
  await database.onApplicationShutdown();
  const reopened = (await setup(await open(dir))).service;
  expect(await reopened.get(result.chat.voiceChatRef)).toEqual(result.chat);
  expect(await reopened.getPluginPolicy(config.pluginId)).toEqual(policy);
  expect(await reopened.getConfig(result.chat.voiceChatRef)).toEqual({ ...config, configRevision: 0 });
});

it('rolls back the voice table when the 0006 migration receipt cannot be recorded', async () => {
  const dir = scratch();
  const { db, session, history } = await existingDatabase(dir);
  const before = await workData(db);
  await db.exec(`CREATE TRIGGER fail_voice_migration BEFORE INSERT ON schema_migrations
    WHEN NEW.name = '${migration}' BEGIN SELECT RAISE(ABORT, 'failed receipt'); END;`);
  await db.close();
  await expect(async () => await open(dir)).rejects.toThrow(/failed receipt/);
  const check = await AsyncSqlite.open(join(dir, DB_FILE));
  try {
    expect(await check.prepare("SELECT name FROM sqlite_master WHERE name = 'voice_chats'").get()).toBeUndefined();
    expect(await check.prepare('SELECT name FROM schema_migrations WHERE name = ?').get(migration)).toBeUndefined();
    expect(await workData(check)).toEqual(before);
    expect(readFileSync(session, 'utf8')).toBe(history);
    await check.exec('DROP TRIGGER fail_voice_migration');
  } finally {
    await check.close();
  }
  expect(
    await (await open(dir)).db.prepare('SELECT name FROM schema_migrations WHERE name = ?').get(migration),
  ).toBeDefined();
});
