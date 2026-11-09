import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB_KEY_ACCOUNT, VOICE_CONTROL_MAX_BYTES } from '@pi-kit/protocol';
import { MemorySecretStore } from '@pi-kit/secret-store';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, expect, it, vi } from 'vitest';
import { DatabaseService, DB_FILE, schemaHash } from '../db/database.service';
import { isPlainDatabase, newDatabaseKey, useKey } from '../db/encryption';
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
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pk-voice-chats-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function open(dir: string, key?: string) {
  const database = new DatabaseService({ dataDir: dir }, { key });
  cleanup.push(() => database.onApplicationShutdown());
  return database;
}

function setup(database = open(scratch())) {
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

it('persists one chat per createId across connections, restarts and later edits', () => {
  const dir = scratch();
  const first = open(dir);
  const { service, input } = setup(first);
  expect(first.db.prepare('SELECT name FROM schema_migrations WHERE name = ?').get(migration)).toBeDefined();
  const result = service.create(input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const chat = result.chat;
  const { voiceChatRef } = chat;
  expect(chat).toEqual({
    voiceChatRef,
    projectRef: input.projectRef,
    title: input.title,
    createdAt: expect.any(Number),
  });

  const second = setup(open(dir)).service;
  expect(second.get(voiceChatRef)).toEqual(chat);
  expect(second.getConfig(voiceChatRef)).toEqual({ ...config, configRevision: 0 });
  expect(
    second.updateConfig({
      voiceChatRef,
      expectedRevision: 0,
      config: { ...config, mutableConfig: { voice: 'new-voice' } },
    }).kind,
  ).toBe('updated');
  first.onApplicationShutdown();

  const reopened = setup(open(dir)).service;
  expect(
    reopened.create({
      ...input,
      config: {
        ...config,
        fixedConfig: { options: [1, 2], speech: { model: 'fixed-model', provider: 'tts' } },
        mutableConfig: { locale: 'en', voice: 'initial-voice' },
      },
    }),
  ).toEqual({ kind: 'replayed', chat });
  expect(reopened.create({ ...input, title: 'Other title' })).toEqual({ kind: 'idConflict' });
  expect(reopened.create({ ...input, projectRef: { ...input.projectRef, cwd: '/other' } })).toEqual({
    kind: 'idConflict',
  });
  expect(reopened.create({ ...input, config: { ...config, mutableConfig: { voice: 'new-voice' } } })).toEqual({
    kind: 'idConflict',
  });
  expect(reopened.getConfig(voiceChatRef)).toEqual({
    ...config,
    configRevision: 1,
    mutableConfig: { voice: 'new-voice' },
  });
  expect(first.db.open).toBe(false);
});

it('guards the full fixed binding and only changes mutable configuration at the expected revision', () => {
  const { service, input } = setup();
  const result = service.create(input);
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
    expect(service.updateConfig({ voiceChatRef, expectedRevision: 0, config: { ...config, ...change } })).toEqual({
      kind: 'bindingConflict',
    });
  }
  const updated = { ...config, mutableConfig: { voice: 'replacement' } };
  expect(
    service.updateConfig({
      voiceChatRef,
      expectedRevision: 0,
      config: { ...updated, provenance: { pluginVersion: '2.0.0' } },
    }),
  ).toEqual({ kind: 'updated', config: { ...updated, configRevision: 1 } });
  expect(service.updateConfig({ voiceChatRef, expectedRevision: 0, config })).toEqual({
    kind: 'revisionConflict',
    currentRevision: 1,
  });
  expect(service.getConfig(voiceChatRef)).toEqual({ ...updated, configRevision: 1 });
});

it('does not overwrite another connection that edits between the read and the write', () => {
  const dir = scratch();
  const first = setup(open(dir));
  const second = setup(open(dir));
  const result = first.service.create(first.input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const { voiceChatRef } = result.chat;
  const winner = { ...config, mutableConfig: { voice: 'winner' } };
  const update = first.repository.updateConfig.bind(first.repository);
  vi.spyOn(first.repository, 'updateConfig').mockImplementationOnce((...args) => {
    expect(second.service.updateConfig({ voiceChatRef, expectedRevision: 0, config: winner }).kind).toBe('updated');
    return update(...args);
  });
  expect(first.service.updateConfig({ voiceChatRef, expectedRevision: 0, config })).toEqual({
    kind: 'revisionConflict',
    currentRevision: 1,
  });
  expect(first.service.getConfig(voiceChatRef)).toEqual({ ...winner, configRevision: 1 });
});

it('reserves room for the revision at the configuration size limit', () => {
  const { service, input } = setup();
  const snapshot = { ...config, fixedConfig: { padded: '' } };
  const overhead = Buffer.byteLength(JSON.stringify({ ...snapshot, configRevision: Number.MAX_SAFE_INTEGER }));
  const limit = {
    ...snapshot,
    fixedConfig: { padded: 'x'.repeat(VOICE_CONTROL_MAX_BYTES - overhead) },
  };
  expect(() =>
    service.create({ ...input, config: { ...limit, fixedConfig: { padded: limit.fixedConfig.padded + 'x' } } }),
  ).toThrow();
  const result = service.create({ ...input, config: limit });
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const { voiceChatRef } = result.chat;
  expect(() =>
    service.updateConfig({
      voiceChatRef,
      expectedRevision: 0,
      config: { ...limit, mutableConfig: { ...limit.mutableConfig, locale: limit.mutableConfig.locale + 'x' } },
    }),
  ).toThrow();
  for (let revision = 0; revision < 10; revision++) {
    expect(service.updateConfig({ voiceChatRef, expectedRevision: revision, config: limit }).kind).toBe('updated');
  }
  expect(service.getConfig(voiceChatRef)).toEqual({ ...limit, configRevision: 10 });
});

it('validates canonical shape, and scopes operations to the owning backend', () => {
  const { service, input } = setup();
  const foreign = randomUUID();
  expect(() => service.create({ ...input, projectRef: { instanceId: foreign, cwd } })).toThrow();
  expect(() => service.create({ ...input, config: { ...config, configRevision: 4 } as typeof config })).toThrow();
  expect(() =>
    service.create({ ...input, config: { ...config, fixedConfig: undefined } as unknown as typeof config }),
  ).toThrow();
  const result = service.create(input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  const foreignRef = { ...result.chat.voiceChatRef, instanceId: foreign };
  expect(service.get(foreignRef)).toBeUndefined();
  expect(service.getConfig(foreignRef)).toBeUndefined();
  expect(service.updateConfig({ voiceChatRef: foreignRef, expectedRevision: 0, config })).toEqual({ kind: 'notFound' });
});

it('persists validated host policy by plugin independently of the chat snapshot', () => {
  const dir = scratch();
  const { service } = setup(open(dir));
  const custom = { inactivitySeconds: 180, countdownSeconds: 45 };
  expect(service.getPluginPolicy(config.pluginId)).toEqual({ inactivitySeconds: 120, countdownSeconds: 30 });
  expect(service.setPluginPolicy(config.pluginId, custom)).toEqual(custom);
  expect(() => service.setPluginPolicy(config.pluginId, { inactivitySeconds: 5 })).toThrow();
  const reopened = setup(open(dir)).service;
  expect(reopened.getPluginPolicy(config.pluginId)).toEqual(custom);
  expect(reopened.getPluginPolicy('other-plugin')).toEqual({ inactivitySeconds: 120, countdownSeconds: 30 });
});

function existingDatabase(dir: string, key?: string) {
  const db = new Database(join(dir, DB_FILE));
  cleanup.push(() => {
    if (db.open) db.close();
  });
  if (key) useKey(db, key);
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, sha256 TEXT)');
  const source = join(import.meta.dirname, '../db/migrations');
  for (const name of readdirSync(source)
    .filter((name) => /^000[1-5]_.*\.sql$/.test(name))
    .sort()) {
    const sql = readFileSync(join(source, name), 'utf8');
    db.exec(sql);
    db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(name, 1, schemaHash(sql));
  }
  const session = join(dir, 'kept.jsonl');
  const history = '{"type":"session","id":"existing-work"}\n';
  writeFileSync(session, history);
  db.prepare('INSERT INTO threads (id, session_path, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
    'existing-work',
    session,
    cwd,
    1,
    2,
  );
  db.prepare('INSERT INTO workspaces (cwd, name, last_opened_at) VALUES (?, ?, ?)').run(cwd, 'Project', 3);
  db.prepare("INSERT INTO settings (key, value_json) VALUES ('theme', ?), ('credentialDates', ?)").run('"dark"', '{}');
  db.prepare("INSERT INTO thread_events (thread_id, event_json, type) VALUES ('existing-work', '{}', 'test')").run();
  return { db, session, history };
}

function workData(db: Database.Database) {
  return ['threads', 'workspaces', 'settings', 'thread_events'].map((table) =>
    db.prepare('SELECT * FROM ' + table).all(),
  );
}

it('upgrades an encrypted 0005 profile and keeps the existing work data and protection', async () => {
  const dir = scratch();
  const key = newDatabaseKey();
  const { db, session, history } = existingDatabase(dir, key);
  const before = workData(db);
  db.close();
  const store = new MemorySecretStore();
  await store.set(DB_KEY_ACCOUNT, key);
  vi.stubEnv('PI_KIT_DB_KEY', undefined);
  const database = await DatabaseService.create({ dataDir: dir }, store, false).finally(() => vi.unstubAllEnvs());
  cleanup.push(() => database.onApplicationShutdown());
  expect(database.protection.state).toBe('encrypted');
  expect(database.db.prepare('SELECT name FROM schema_migrations WHERE name = ?').get(migration)).toBeDefined();
  const { service, input } = setup(database);
  const result = service.create(input);
  if (result.kind !== 'created') throw new Error('Expected a new chat');
  expect(workData(database.db)).toEqual(before);
  expect(readFileSync(session, 'utf8')).toBe(history);
  const policy = service.setPluginPolicy(config.pluginId, { inactivitySeconds: 180 });
  database.onApplicationShutdown();
  expect(isPlainDatabase(database.path)).toBe(false);
  expect(readFileSync(database.path).includes(Buffer.from('fixed-model'))).toBe(false);
  const wrong = new Database(database.path, { readonly: true });
  try {
    useKey(wrong, newDatabaseKey());
    expect(() => wrong.prepare('SELECT * FROM voice_chats').all()).toThrow();
  } finally {
    wrong.close();
  }
  const reopened = setup(open(dir, key)).service;
  expect(reopened.get(result.chat.voiceChatRef)).toEqual(result.chat);
  expect(reopened.getPluginPolicy(config.pluginId)).toEqual(policy);
  expect(reopened.getConfig(result.chat.voiceChatRef)).toEqual({ ...config, configRevision: 0 });
});

it('rolls back the voice table when the 0006 migration receipt cannot be recorded', () => {
  const dir = scratch();
  const { db, session, history } = existingDatabase(dir);
  const before = workData(db);
  db.exec(`CREATE TRIGGER fail_voice_migration BEFORE INSERT ON schema_migrations
    WHEN NEW.name = '${migration}' BEGIN SELECT RAISE(ABORT, 'failed receipt'); END;`);
  db.close();
  expect(() => open(dir)).toThrow(/failed receipt/);
  const check = new Database(join(dir, DB_FILE));
  try {
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'voice_chats'").get()).toBeUndefined();
    expect(check.prepare('SELECT name FROM schema_migrations WHERE name = ?').get(migration)).toBeUndefined();
    expect(workData(check)).toEqual(before);
    expect(readFileSync(session, 'utf8')).toBe(history);
    check.exec('DROP TRIGGER fail_voice_migration');
  } finally {
    check.close();
  }
  expect(open(dir).db.prepare('SELECT name FROM schema_migrations WHERE name = ?').get(migration)).toBeDefined();
});
