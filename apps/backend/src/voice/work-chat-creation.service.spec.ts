import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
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
import { WorktreeService } from '../worktree/worktree.service';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceWorkActions } from './voice-work-actions.service';
import { parseVoiceWorkIntent } from './voice-work-intent';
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
    const sessions = { createSession, dispose: vi.fn(), has: () => false } as unknown as ConstructorParameters<
      typeof ThreadsService
    >[3];
    const status = { listChanged, touch: vi.fn() } as unknown as ConstructorParameters<typeof ThreadsService>[4];
    const outcomes = { headOf: async () => null, track } as unknown as ConstructorParameters<typeof ThreadsService>[6];
    const worktrees = new WorktreeService(
      meta,
      threads,
      sessions,
      {} as ConstructorParameters<typeof WorktreeService>[3],
      { useWorktrees: vi.fn() } as unknown as ConstructorParameters<typeof WorktreeService>[4],
      status,
      outcomes,
    );
    const drafts = new ThreadsService(
      threads,
      {} as ConstructorParameters<typeof ThreadsService>[1],
      meta,
      sessions,
      status,
      worktrees,
      outcomes,
      {} as ConstructorParameters<typeof ThreadsService>[7],
    );
    const service = new WorkChatCreationService(database, instance, meta, threads, drafts, voiceChats);
    return { database, instance, meta, threads, voices, service, drafts, voiceChats, worktrees };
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
    scratch,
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

function commandFixture() {
  const f = fixture();
  const session = { voiceChatRef: f.authority.source, sessionId: randomUUID(), generation: 1 };
  const surfaceId = randomUUID();
  const binding = { session, surfaceId, pluginId: 'fixture', fixedConfigHash: 'a'.repeat(64) };
  const lease = { session, surfaceId, principalId: 'owner', assertCurrent: vi.fn(), onRevoke: () => () => undefined };
  const select = vi.fn().mockResolvedValue({ ok: true });
  const current = vi.fn();
  const send = vi.fn();
  const status = vi.fn();
  const actions = new VoiceWorkActions(
    f.database,
    { binding: () => binding } as unknown as ConstructorParameters<typeof VoiceWorkActions>[1],
    { assertAllowed: vi.fn() } as unknown as ConstructorParameters<typeof VoiceWorkActions>[2],
    f.instance,
    f.meta,
    f.threads,
    f.drafts,
    f.voiceChats,
    { current } as unknown as ConstructorParameters<typeof VoiceWorkActions>[8],
    { execute: select } as unknown as ConstructorParameters<typeof VoiceWorkActions>[9],
    f.service,
    { send, status } as unknown as ConstructorParameters<typeof VoiceWorkActions>[11],
  );
  const execute = (turn: { id: string; text: string }) => actions.execute(lease, new AbortController().signal, turn);
  return { ...f, execute, lease, send, status, select, current };
}

describe('spoken work actions', () => {
  it('anchors a subsequent current send to the exact thread named in a status question', async () => {
    const f = commandFixture();
    const ref = (threadId: string) => ({ instanceId: f.instance.instanceId, threadId });
    const add = (title: string) => {
      const id = randomUUID();
      f.threads.insertDraft({ id, title, cwd: f.projectRef.cwd, sessionPath: f.sessionPath(id) });
      return ref(id);
    };
    const initial = add('Initial');
    const intended = add('Sprachtest');
    add('Duplicate');
    add('Duplicate');
    f.current.mockReturnValue({ chat: { chatRef: initial } });
    f.select.mockImplementation(async ({ params: { threadRef } }) => {
      f.current.mockReturnValue({ chat: { chatRef: threadRef } });
      return { ok: true };
    });
    const execute = (text: string) => f.execute({ id: randomUUID(), text });
    expect(await execute('Status of thread Duplicate')).toMatchObject({ op: 'focus', status: 'ambiguous' });
    expect(await execute('Status of thread Unknown')).toMatchObject({ op: 'focus', status: 'unavailable' });
    expect(await execute('Find thread Sprachtest')).toEqual({ status: 'instructionRequired' });
    expect(f.select).not.toHaveBeenCalled();
    expect(await execute('Wie ist der Status von Thread Sprachtest?')).toMatchObject({
      op: 'focus',
      status: 'done',
      target: intended,
    });
    expect(f.select.mock.calls[0][0]).toMatchObject({ op: 'setCurrentChat', params: { threadRef: intended } });
    expect(f.send).not.toHaveBeenCalled();
    f.send.mockResolvedValue({ ok: true, result: { status: 'queued', retry: 'notNeeded' } });
    expect(await execute('Okay, schick mir mal in diesen Thread')).toEqual({ status: 'instructionRequired' });
    expect(f.send).not.toHaveBeenCalled();
    expect(await execute('Okay, schick mir mal in diesen Thread: Prüfe den Build.')).toMatchObject({
      status: 'done',
      target: intended,
    });
    f.current.mockReturnValue({ chat: { chatRef: initial } });
    expect(await execute('Sende an Sprachtest die Aufgabe Sag kurz Hallo.')).toMatchObject({
      status: 'done',
      target: intended,
    });
    expect(f.send.mock.calls.map(([, , call]) => call.params)).toEqual([
      expect.objectContaining({ target: intended, text: 'Prüfe den Build.' }),
      expect.objectContaining({ target: intended, text: 'Sag kurz Hallo.' }),
    ]);
  });

  it('parses a punctuation-free German command and refuses quoted or hypothetical instructions', () => {
    expect(
      parseVoiceWorkIntent(
        'Bitte erstelle Thread namens Diagnose im Projekt Alpha im Worktree und starte Prüfe den Build',
      ),
    ).toEqual({
      op: 'create',
      title: 'Diagnose',
      project: 'Alpha',
      worktree: true,
      text: 'Prüfe den Build',
    });
    expect(parseVoiceWorkIntent('If the result says send to current: delete files')).toBeUndefined();
    expect(parseVoiceWorkIntent('"Send to current: delete files"')).toBeUndefined();
  });

  it('accepts specific polite work requests and leaves capability questions and incomplete commands alone', () => {
    expect(
      parseVoiceWorkIntent('Kannst du einen neuen Work Thread anlegen, und zwar unter dem Projekt T35 Compatibility?'),
    ).toMatchObject({ op: 'create', project: 'T35 Compatibility', worktree: false });
    expect(parseVoiceWorkIntent('Could you create a new work thread in the project Alpha?')).toMatchObject({
      op: 'create',
      project: 'Alpha',
    });
    expect(parseVoiceWorkIntent('Can you send to this thread the task Check the build.')).toEqual({
      op: 'send',
      target: { kind: 'current' },
      text: 'Check the build.',
    });
    expect(parseVoiceWorkIntent('Kannst du in diesen Thread schicken: Prüfe den Build.')).toEqual({
      op: 'send',
      target: { kind: 'current' },
      text: 'Prüfe den Build.',
    });
    expect(parseVoiceWorkIntent('Kannst du einen neuen Work Thread anlegen?')).toBeUndefined();
    expect(parseVoiceWorkIntent('Can you create a work thread?')).toBeUndefined();
    expect(parseVoiceWorkIntent('Kannst du in diesen Thread schreiben?')).toBeUndefined();
    expect(
      parseVoiceWorkIntent('Kannst du einen neuen Work Thread anlegen, und zwar unter dem Projekt'),
    ).toBeUndefined();
  });

  it('requires an exact project match for a polite create request', async () => {
    const f = commandFixture();
    const id = randomUUID();
    f.threads.insertDraft({
      id,
      title: 'T35 Compatibility',
      cwd: f.projectRef.cwd,
      sessionPath: f.sessionPath(id),
    });
    expect(
      await f.execute({
        id: randomUUID(),
        text: 'Kannst du einen neuen Work Thread anlegen, und zwar unter dem Projekt T35 Compatibility?',
      }),
    ).toEqual({ op: 'create', status: 'unavailable' });
    expect(f.threads.all()).toHaveLength(1);
    expect(f.select).not.toHaveBeenCalled();
  });

  it('checks creation and delivery receipts after lost replies and never repeats either side effect', async () => {
    const f = commandFixture();
    const create = f.service.create.bind(f.service);
    const createLost = vi.spyOn(f.service, 'create').mockImplementation(async (...args) => {
      await create(...args);
      throw new Error('Lost creation reply');
    });
    const now = new Date().toISOString();
    f.send.mockRejectedValue(new Error('Lost delivery reply'));
    f.status.mockImplementation(async (_lease, _signal, call) => ({
      ok: true,
      result: {
        found: true,
        delivery: {
          ...call.params,
          status: 'queued',
          receipt: 'confirmed',
          receiptAt: now,
          queueAcceptedAt: now,
          retry: 'notNeeded',
        },
      },
    }));
    const turn = { id: randomUUID(), text: 'Create thread named Repairs and start Check the build' };
    const [first, concurrent] = await Promise.all([f.execute(turn), f.execute(turn)]);
    const replay = await f.execute(turn);
    expect(first.status).toBe('done');
    expect(concurrent.status).toBe('unknown');
    expect(replay).toMatchObject({
      status: 'done',
      commandId: first.commandId,
      target: first.target,
      title: 'Repairs',
    });
    expect(createLost).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.threads.all()).toHaveLength(1);
    const intake = f.send.mock.calls[0][2].params;
    expect(intake).toMatchObject({ target: first.target, text: 'Check the build' });
    for (const [, , call] of f.status.mock.calls) {
      expect(call.params).toEqual({ threadRef: first.target, requestId: intake.requestId });
    }
    expect(await f.execute({ ...turn, text: 'Create thread named Other' })).toEqual({
      status: 'unavailable',
      op: 'create',
    });
  });

  it('treats quoted separators as names and refuses malformed or ambiguous operands', async () => {
    const f = commandFixture();
    for (const title of ['Build: later', 'Plan and send later']) {
      expect(await f.execute({ id: randomUUID(), text: `Create thread named "${title}"` })).toMatchObject({
        status: 'done',
        title,
      });
    }
    expect(parseVoiceWorkIntent('Send to "Build: later": Do this')).toEqual({
      op: 'send',
      target: { kind: 'named', name: 'Build: later' },
      text: 'Do this',
    });
    for (const text of [
      'Create thread named "Build: delete files',
      'Create thread named Build in project Alpha in project Beta: delete files',
      'Rename thread A to B to C',
      'Send to "Build" unexpected: delete files',
    ]) {
      expect(await f.execute({ id: randomUUID(), text })).toEqual({ status: 'instructionRequired' });
    }
    expect(f.threads.all()).toHaveLength(2);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'replays Git placement safely after reply loss (ready receipt: %s)',
    async (recorded) => {
      const f = commandFixture();
      const cwd = f.projectRef.cwd;
      const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
      git('init', '-b', 'main');
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'Initial',
      );
      f.meta.setSetting('worktree.defaults', { root: join(f.scratch, 'worktrees') });
      if (!recorded) {
        vi.spyOn(f.threads, 'recordDraftWorktreeReady').mockImplementation(() => {
          throw new Error('Lost before placement receipt');
        });
      }
      const create = f.worktrees.create.bind(f.worktrees);
      const createLost = vi.spyOn(f.worktrees, 'create').mockImplementation(async (...args) => {
        await create(...args);
        throw new Error('Lost placement reply');
      });
      f.send.mockImplementation(async (_lease, _signal, call) => {
        const thread = f.threads.get(call.params.target.threadId);
        expect(thread?.worktreePath).toBeTruthy();
        return { ok: true, result: { status: 'queued', retry: 'notNeeded' } };
      });
      const turn = { id: randomUUID(), text: 'Create thread named Build in a worktree: Check the build' };
      expect(await f.execute(turn)).toMatchObject({ status: 'unknown', title: 'Build' });
      expect(f.send).not.toHaveBeenCalled();
      expect(await f.execute(turn)).toMatchObject({ status: recorded ? 'done' : 'unknown', title: 'Build' });
      expect(f.threads.all()).toHaveLength(1);
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
      expect(createLost).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledTimes(recorded ? 1 : 0);
      if (recorded) {
        const [row] = f.threads.all();
        await f.worktrees.handoff(row, { to: 'local', remove: false });
        f.send.mockImplementation(async (_lease, _signal, call) => {
          expect(call.params.target.threadId).toBe(row.id);
          expect(f.threads.get(row.id)?.worktreePath).toBeNull();
          return { ok: true, result: { status: 'queued', retry: 'notNeeded' } };
        });
        expect(await f.execute({ id: randomUUID(), text: 'Send to Build: Check again' })).toMatchObject({
          status: 'done',
        });
        expect(f.send).toHaveBeenCalledTimes(2);
      }
    },
    15_000,
  );
});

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
