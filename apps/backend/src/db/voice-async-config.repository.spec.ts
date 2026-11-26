import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseService } from './database.service';
import { PluginConfigRepository, type VoiceConfigPlan } from './plugin-config.repository';
import { VoiceChatsRepository } from './voice-chats.repository';
const snapshot = {
  pluginId: 'saved-plugin',
  profileId: 'saved-profile',
  configSchemaVersion: 1,
  fixedConfig: { model: 'saved-model' },
  mutableConfig: { voice: 'saved-voice' },
  configRevision: 0,
  provenance: { pluginVersion: '1' },
};
async function fixture(work: (db: DatabaseService, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'pk-voice-async-config-'));
  const db = await DatabaseService.create({ dataDir: dir });
  try {
    await work(db, dir);
  } finally {
    await db.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  }
}
function input(dir: string) {
  return {
    ...snapshot,
    id: 'chat',
    createId: 'create',
    createFingerprint: 'fingerprint',
    projectCwd: dir,
    title: 'Saved voice chat',
    createdAt: 123,
  };
}
it('preserves saved chat identity and JSON config across reopen, replay and revision conflicts', async () => {
  await fixture(async (db, dir) => {
    const chats = new VoiceChatsRepository(db);
    expect((await chats.create(input(dir))).kind).toBe('created');
    expect((await chats.create({ ...input(dir), id: 'replacement' })).kind).toBe('replayed');
    expect((await chats.create({ ...input(dir), createFingerprint: 'different' })).kind).toBe('idConflict');
    expect(await chats.updateConfig('chat', 0, { configRevision: 1, mutableConfig: { voice: 'new' } })).toBe(true);
    expect(await chats.updateConfig('chat', 0, { configRevision: 2, mutableConfig: {} })).toBe(false);
    await db.onApplicationShutdown();
    const reopened = await DatabaseService.create({ dataDir: dir });
    try {
      const saved = new VoiceChatsRepository(reopened);
      expect(await saved.get('chat')).toEqual({
        id: 'chat',
        projectCwd: dir,
        title: 'Saved voice chat',
        createdAt: 123,
      });
      expect(await saved.getConfig('chat')).toEqual({
        ...snapshot,
        configRevision: 1,
        mutableConfig: { voice: 'new' },
      });
    } finally {
      await reopened.onApplicationShutdown();
    }
  });
});
it('awaits credential references and commits them atomically with the chat mutation', async () => {
  await fixture(async (db, dir) => {
    const repository = new PluginConfigRepository(db),
      chats = new VoiceChatsRepository(db);
    await repository.putDialog('dialog', {}, { token: 'token' });
    const plan = {
      dialog: { id: 'dialog', token: 'token' },
      ownerKey: 'voice-chat:create',
      config: snapshot,
      actions: { apiKey: 'replace' },
      baseReferences: {},
      reply: {},
      instanceId: db.instanceId,
    } as unknown as VoiceConfigPlan;
    await repository.claim('operation', 'fingerprint', undefined, plan);
    const { commit, accounts } = await repository.beginAttempt('operation');
    await expect(chats.create(input(dir), commit)).rejects.toThrow();
    expect(await chats.get('chat')).toBeUndefined();
    expect(await repository.getReferences(plan.ownerKey)).toEqual({});
    await repository.readyCredential(commit, accounts.apiKey);
    expect((await chats.create(input(dir), commit)).kind).toBe('created');
    expect(await repository.getReferences(plan.ownerKey)).toEqual(accounts);
    expect((await repository.getOperation('operation'))?.result).toBeDefined();
    const stored = await db.db.prepare('SELECT mutable_config, fixed_config FROM voice_chats WHERE id = ?').get('chat');
    expect(JSON.stringify(stored)).not.toContain(accounts.apiKey);
  });
});
it('loads legacy snapshot defaults without overwriting them during initialization', async () => {
  await fixture(async (db) => {
    await db.db.prepare('INSERT INTO settings(key, value_json) VALUES (?, ?)').run('legacy', JSON.stringify(snapshot));
    const repository = new PluginConfigRepository(db);
    expect(await repository.getDefaults('legacy')).toEqual(snapshot);
    await repository.initializeDefaults('legacy', { ...snapshot, configRevision: 2 });
    expect(await repository.getProfileDefaults('legacy')).toEqual({ snapshot });
  });
});
