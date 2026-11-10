import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { VoiceChatsRepository } from '../db/voice-chats.repository';
import { ThreadsService } from '../threads/threads.service';
import { VoiceChatsService } from './voice-chats.service';
import { WorkChatCreationService } from './work-chat-creation.service';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture() {
  const root = fileURLToPath(new URL('../../../../tmp/t30-work-creation-tests', import.meta.url));
  mkdirSync(root, { recursive: true });
  const canonicalRoot = realpathSync.native(root);
  const scratch = mkdtempSync(join(canonicalRoot, 'draft-'));
  cleanups.push(() => {
    if (dirname(realpathSync.native(scratch)) !== canonicalRoot) throw new Error('Unexpected work creation fixture.');
    rmSync(scratch, { recursive: true, force: true });
  });
  const dataDir = join(scratch, 'data');
  const cwd = join(scratch, 'project');
  mkdirSync(cwd);
  const sessionPath = (id: string) => join(scratch, id + '.jsonl');
  const makeDraft = async (folder: string, id: string) => ({ id, cwd: folder, path: sessionPath(id) });
  const createSession = vi.fn(makeDraft);
  const listChanged = vi.fn();
  const track = vi.fn(async () => undefined);

  function open() {
    const database = new DatabaseService({ dataDir });
    cleanups.push(() => database.onApplicationShutdown());
    const instance = new InstanceRepository(database);
    const meta = new MetaRepository(database, instance);
    const threads = new ThreadsRepository(database);
    const voices = new VoiceChatsRepository(database);
    const voiceChats = new VoiceChatsService(voices, instance, meta);
    const drafts = new ThreadsService(
      threads,
      {} as ConstructorParameters<typeof ThreadsService>[1],
      meta,
      { createSession } as unknown as ConstructorParameters<typeof ThreadsService>[3],
      { listChanged } as unknown as ConstructorParameters<typeof ThreadsService>[4],
      {} as ConstructorParameters<typeof ThreadsService>[5],
      { headOf: async () => null, track } as unknown as ConstructorParameters<typeof ThreadsService>[6],
      {} as ConstructorParameters<typeof ThreadsService>[7],
    );
    const service = new WorkChatCreationService(database, instance, meta, threads, drafts, voiceChats);
    return { database, instance, meta, threads, voices, service };
  }
  const current = open();
  current.meta.touchWorkspace(cwd);
  const voiceChatId = randomUUID();
  current.voices.create({
    id: voiceChatId,
    createId: randomUUID(),
    createFingerprint: 'fixture',
    projectCwd: cwd,
    title: 'Source voice chat',
    createdAt: Date.now(),
    pluginId: 'test',
    profileId: 'modular',
    configSchemaVersion: 1,
    fixedConfig: {},
    mutableConfig: {},
    configRevision: 0,
    provenance: { pluginVersion: '1.0.0' },
  });
  const projectRef = { instanceId: current.instance.instanceId, cwd };
  const source = { instanceId: projectRef.instanceId, voiceChatId };
  const authority = { source, assertCurrent: vi.fn() };
  return {
    ...current,
    open,
    projectRef,
    authority,
    createSession,
    makeDraft,
    sessionPath,
    listChanged,
    track,
    input: { projectRef, requestId: randomUUID() },
  };
}

describe('work chat creation', () => {
  it('publishes one ordinary draft for concurrent same-ID calls and replays after database reopen', async () => {
    const f = fixture();
    const [a, b] = await Promise.all([
      f.service.create({ ...f.input, title: '  Draft  ' }, f.authority),
      f.service.create({ ...f.input, title: 'Draft' }, f.authority),
    ]);
    expect(a).toEqual(b);
    expect(f.threads.all()).toHaveLength(1);
    expect(f.threads.get(a.threadRef.threadId)).toMatchObject({ title: 'Draft', messageCount: 0, origin: 'app' });
    expect(existsSync(f.sessionPath(a.threadRef.threadId))).toBe(false);
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM thread_events').get()).toEqual({ n: 0 });
    expect(f.listChanged).toHaveBeenCalledOnce();
    expect(f.track).toHaveBeenCalledOnce();
    const preparations = f.createSession.mock.calls.length;
    f.database.onApplicationShutdown();
    const reopened = f.open();
    expect(await reopened.service.create({ ...f.input, title: 'Draft' }, f.authority)).toEqual(a);
    expect(f.createSession).toHaveBeenCalledTimes(preparations);
    await expect(reopened.service.create({ ...f.input, title: 'Different' }, f.authority)).rejects.toMatchObject({
      code: 'ID_CONFLICT',
    });
  });

  it('rolls back the draft if journal publication fails and permits exactly one later result', async () => {
    const f = fixture();
    f.database.db.exec(`
      CREATE TRIGGER refuse_creation BEFORE INSERT ON voice_work_creations
      BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
    `);
    await expect(f.service.create(f.input, f.authority)).rejects.toThrow('fixture failure');
    expect(f.threads.all()).toHaveLength(0);
    expect(f.listChanged).not.toHaveBeenCalled();
    f.database.db.exec('DROP TRIGGER refuse_creation');
    const created = await f.service.create(f.input, f.authority);
    expect(await f.service.create(f.input, f.authority)).toEqual(created);
    expect(f.threads.all()).toHaveLength(1);
  });

  it('rechecks an explicit registered target after draft preparation and on replay', async () => {
    const f = fixture();
    const otherCwd = join(dirname(f.projectRef.cwd), 'other-project');
    mkdirSync(otherCwd);
    f.meta.touchWorkspace(otherCwd);
    const input = { ...f.input, projectRef: { ...f.projectRef, cwd: otherCwd } };
    f.createSession.mockImplementationOnce(async (cwd, id) => {
      f.meta.forgetWorkspace(otherCwd);
      return f.makeDraft(cwd, id);
    });
    await expect(f.service.create(input, f.authority)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.threads.all()).toHaveLength(0);
    f.meta.touchWorkspace(otherCwd);
    const created = await f.service.create(input, f.authority);
    expect(f.threads.get(created.threadRef.threadId)?.cwd).toBe(otherCwd);
    f.meta.forgetWorkspace(otherCwd);
    await expect(f.service.create(input, f.authority)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses revoked authority, remote targets, and unsupported explicit model or effort choices', async () => {
    const f = fixture();
    for (const input of [
      { ...f.input, projectRef: { ...f.projectRef, instanceId: randomUUID() } },
      { ...f.input, model: { provider: 'test', id: 'model' } },
      { ...f.input, thinkingLevel: 'xhigh' },
    ]) {
      await expect(f.service.create(input, f.authority)).rejects.toMatchObject({ code: 'UNSUPPORTED_OPTION' });
    }
    expect(f.createSession).not.toHaveBeenCalled();
    f.createSession.mockImplementationOnce(async (cwd, id) => {
      f.authority.assertCurrent.mockImplementation(() => {
        throw new Error('fixture revoked');
      });
      return f.makeDraft(cwd, id);
    });
    await expect(f.service.create(f.input, f.authority)).rejects.toThrow('fixture revoked');
    expect(f.threads.all()).toHaveLength(0);
  });

  it('retains a deleted result binding without reviving or replacing the chat', async () => {
    const f = fixture();
    const created = await f.service.create(f.input, f.authority);
    f.database.db.prepare('DELETE FROM threads WHERE id = ?').run(created.threadRef.threadId);
    await expect(f.service.create(f.input, f.authority)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.createSession).toHaveBeenCalledOnce();
    expect(f.threads.all()).toHaveLength(0);
  });
});
