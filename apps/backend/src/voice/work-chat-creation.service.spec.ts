import { ThreadProtectionTesting } from '../pi/thread-protection.testing';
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
import type { VoiceWorkDelivery } from './voice-work-delivery';
import type { VoiceWorkIntent } from './voice-work-intent';
import { WorkChatCreationService } from './work-chat-creation.service';

const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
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

  async function open() {
    const database = await DatabaseService.create({ dataDir });
    cleanups.push(async () => await database.onApplicationShutdown());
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
      ThreadProtectionTesting.bypass(),
    );
    const service = new WorkChatCreationService(database, instance, meta, threads, drafts, voiceChats);
    return { database, instance, meta, threads, voices, service, drafts, voiceChats, worktrees };
  }
  const current = await open();
  await current.meta.touchWorkspace(cwd);
  const voiceChatId = randomUUID();
  await current.voices.create({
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

async function commandFixture() {
  const f = await fixture();
  const session = { voiceChatRef: f.authority.source, sessionId: randomUUID(), generation: 1 };
  const surfaceId = randomUUID();
  const binding = { session, surfaceId, pluginId: 'fixture', fixedConfigHash: 'a'.repeat(64) };
  const lease = { session, surfaceId, principalId: 'owner', assertCurrent: vi.fn(), onRevoke: () => () => undefined };
  const select = vi.fn(async (_call, context) => {
    context.assertCurrent();
    context.selectionRecorded?.();
    return { ok: true };
  });
  const current = vi.fn();
  const recent = vi.fn().mockReturnValue([]);
  const send = vi.fn();
  const status = vi.fn();
  const availabilityError = vi.fn<VoiceWorkDelivery['availabilityError']>().mockReturnValue(undefined);
  const actions = new VoiceWorkActions(
    f.database,
    { binding: () => binding } as unknown as ConstructorParameters<typeof VoiceWorkActions>[1],
    { assertAllowed: vi.fn() } as unknown as ConstructorParameters<typeof VoiceWorkActions>[2],
    f.instance,
    f.meta,
    f.threads,
    f.drafts,
    f.voiceChats,
    { current, list: recent } as unknown as ConstructorParameters<typeof VoiceWorkActions>[8],
    { execute: select } as unknown as ConstructorParameters<typeof VoiceWorkActions>[9],
    f.service,
    { send, status, availabilityError } as unknown as ConstructorParameters<typeof VoiceWorkActions>[11],
  );
  const execute = async (turn: { id: string; intent: VoiceWorkIntent }) =>
    await actions.executeAuthorized(lease, new AbortController().signal, turn.id, turn.intent);
  return { ...f, execute, lease, send, status, select, current, recent, availabilityError };
}

describe('spoken work actions', () => {
  it('rejects duplicate names and accepts an exact pinned target', async () => {
    const f = await commandFixture();
    const otherProject = join(f.scratch, 'other');
    mkdirSync(otherProject);
    await f.meta.touchWorkspace(otherProject);
    const add = async (cwd: string) => {
      const id = randomUUID();
      await f.threads.insertDraft({ id, title: 'Sprachtest', cwd, sessionPath: f.sessionPath(id) });
      return { instanceId: f.instance.instanceId, threadId: id };
    };
    const used = await add(f.projectRef.cwd);
    const other = await add(otherProject);
    const focus = async (target: Extract<VoiceWorkIntent, { target: unknown }>['target']) =>
      await f.execute({ id: randomUUID(), intent: { op: 'focus', target } });
    expect(await focus({ kind: 'named', name: 'Sprachtest' })).toMatchObject({ status: 'ambiguous' });
    expect(await focus({ kind: 'pinned', ref: used })).toMatchObject({ status: 'done', target: used });
    expect(await focus({ kind: 'pinned', ref: other })).toMatchObject({ status: 'done', target: other });
    expect(f.select).toHaveBeenCalledTimes(2);
  });

  it('retains a committed focus receipt when the selection reply is lost', async () => {
    const f = await commandFixture();
    const id = randomUUID();
    const ref = { instanceId: f.instance.instanceId, threadId: id };
    await f.threads.insertDraft({ id, title: 'Audio', cwd: f.projectRef.cwd, sessionPath: f.sessionPath(id) });
    f.select.mockImplementationOnce(async (_call, context) => {
      await context.assertCurrent();
      await context.selectionRecorded?.();
      throw new Error('Selection reply lost after publication');
    });
    const turn = { id: randomUUID(), intent: { op: 'focus', target: { kind: 'pinned', ref } } as const };
    const receipt = await f.execute(turn);
    expect(receipt).toMatchObject({ status: 'done', target: ref });
    expect(await f.execute(turn)).toEqual(receipt);
    expect(f.select).toHaveBeenCalledOnce();
  });

  it('rejects an archived focus target at selection publication', async () => {
    const f = await commandFixture();
    const id = randomUUID();
    const ref = { instanceId: f.instance.instanceId, threadId: id };
    await f.threads.insertDraft({ id, title: 'Audio', cwd: f.projectRef.cwd, sessionPath: f.sessionPath(id) });
    f.select.mockImplementationOnce(async (_call, context) => {
      await f.threads.update(id, { archived: true });
      await context.assertCurrent();
      await context.selectionRecorded?.();
      return { ok: true };
    });
    expect(
      await f.execute({ id: randomUUID(), intent: { op: 'focus', target: { kind: 'pinned', ref } } }),
    ).toMatchObject({ status: 'unavailable' });
    expect(await f.database.db.prepare('SELECT mutation_done FROM voice_work_commands').get()).toEqual({
      mutation_done: 0,
    });
  });

  it('reports unconfigured delivery before attempting or reconciling a send', async () => {
    const f = await commandFixture();
    const id = randomUUID();
    await f.threads.insertDraft({ id, title: 'Sprachtest', cwd: f.projectRef.cwd, sessionPath: f.sessionPath(id) });
    await f.threads.saveDraftWorktree(id, {});
    const placement = vi.spyOn(f.drafts, 'ensureDraftWorktree');
    const error = {
      code: 'INSTANCE_UNAVAILABLE' as const,
      message: 'Tracked work delivery is not configured for this data directory.',
      recovery: 'none' as const,
    };
    f.availabilityError.mockReturnValue(error);
    const turn = {
      id: randomUUID(),
      intent: { op: 'send', target: { kind: 'named', name: 'Sprachtest' }, text: 'Hallo' } as VoiceWorkIntent,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await f.execute(turn)).toMatchObject({ status: 'unavailable', op: 'send', error });
      expect(
        await f.database.db.prepare('SELECT delivery_started FROM voice_work_commands WHERE turn_id = ?').get(turn.id),
      ).toEqual({ delivery_started: 0 });
    }
    expect(f.send).not.toHaveBeenCalled();
    expect(f.status).not.toHaveBeenCalled();
    expect(placement).not.toHaveBeenCalled();
  });

  it('uses the active default for bare sends and preserves it on one-off sends', async () => {
    const f = await commandFixture();
    const ref = (threadId: string) => ({ instanceId: f.instance.instanceId, threadId });
    const add = async (title: string) => {
      const id = randomUUID();
      await f.threads.insertDraft({ id, title, cwd: f.projectRef.cwd, sessionPath: f.sessionPath(id) });
      return ref(id);
    };
    const initial = await add('Initial');
    const intended = await add('Sprachtest');
    await add('Duplicate');
    await add('Duplicate');
    f.current.mockReturnValue({ chat: { chatRef: initial } });
    f.select.mockImplementation(async ({ params: { threadRef } }, context) => {
      await context.assertCurrent();
      f.current.mockReturnValue({ chat: { chatRef: threadRef } });
      await context.selectionRecorded?.();
      return { ok: true };
    });
    const execute = async (intent: VoiceWorkIntent) => await f.execute({ id: randomUUID(), intent });
    expect(await execute({ op: 'focus', target: { kind: 'named', name: 'Duplicate' } })).toMatchObject({
      op: 'focus',
      status: 'ambiguous',
    });
    expect(await execute({ op: 'focus', target: { kind: 'named', name: 'Unknown' } })).toMatchObject({
      op: 'focus',
      status: 'unavailable',
    });
    expect(f.select).not.toHaveBeenCalled();
    expect(await execute({ op: 'focus', target: { kind: 'named', name: 'Sprachtest' } })).toMatchObject({
      op: 'focus',
      status: 'done',
      target: intended,
    });
    expect(f.select.mock.calls[0][0]).toMatchObject({ op: 'setCurrentChat', params: { threadRef: intended } });
    expect(f.send).not.toHaveBeenCalled();
    f.send.mockResolvedValue({ ok: true, result: { status: 'queued' } });
    expect(f.send).not.toHaveBeenCalled();
    expect(await execute({ op: 'send', target: { kind: 'current' }, text: 'Prüfe den Build.' })).toMatchObject({
      status: 'done',
      target: intended,
    });
    f.current.mockReturnValue({ chat: { chatRef: initial } });
    expect(
      await execute({ op: 'send', target: { kind: 'named', name: 'Sprachtest' }, text: 'Sag kurz Hallo.' }),
    ).toMatchObject({
      status: 'done',
      target: intended,
    });
    expect(f.current().chat.chatRef).toEqual(initial);
    expect(f.select).toHaveBeenCalledOnce();
    expect(f.send.mock.calls.map(([, , call]) => call.params)).toEqual([
      expect.objectContaining({ target: intended, text: 'Prüfe den Build.' }),
      expect.objectContaining({ target: intended, text: 'Sag kurz Hallo.' }),
    ]);
  });

  it('requires an exact project match for a polite create request', async () => {
    const f = await commandFixture();
    const id = randomUUID();
    await f.threads.insertDraft({
      id,
      title: 'T35 Compatibility',
      cwd: f.projectRef.cwd,
      sessionPath: f.sessionPath(id),
    });
    expect(
      await f.execute({
        id: randomUUID(),
        intent: { op: 'create', project: 'T35 Compatibility', worktree: false },
      }),
    ).toEqual({ op: 'create', status: 'unavailable' });
    expect(await f.threads.all()).toHaveLength(1);
    expect(f.select).not.toHaveBeenCalled();
  });

  it('reads known creation and delivery observations after lost replies without redispatching', async () => {
    const f = await commandFixture();
    const create = f.service.create.bind(f.service);
    const createLost = vi.spyOn(f.service, 'create').mockImplementation(async (...args) => {
      await create(...args);
      throw new Error('Lost creation reply');
    });
    f.send.mockRejectedValue(new Error('Lost delivery reply'));
    f.status.mockImplementation(async (_lease, _signal, call) => ({
      ok: true,
      result: {
        found: true,
        delivery: {
          ...call.params,
          status: 'queued',
          deliveryRevision: 1,
        },
      },
    }));
    const turn = {
      id: randomUUID(),
      intent: { op: 'create', title: 'Repairs', text: 'Check the build', worktree: false } as VoiceWorkIntent,
    };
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
    expect(await f.threads.all()).toHaveLength(1);
    const intake = f.send.mock.calls[0][2].params;
    expect(intake).toMatchObject({ target: first.target, text: 'Check the build' });
    for (const [, , call] of f.status.mock.calls) {
      expect(call.params).toEqual({ threadRef: first.target, requestId: intake.requestId });
    }
    expect(await f.execute({ ...turn, intent: { op: 'create', title: 'Other', worktree: false } })).toEqual({
      status: 'unavailable',
      op: 'create',
    });
  });

  it('preserves literal separator characters in authorized titles', async () => {
    const f = await commandFixture();
    for (const title of ['Build: later', 'Plan and send later']) {
      expect(await f.execute({ id: randomUUID(), intent: { op: 'create', title, worktree: false } })).toMatchObject({
        status: 'done',
        title,
      });
    }
    expect(await f.threads.all()).toHaveLength(2);
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'replays Git placement safely after reply loss (ready receipt: %s)',
    async (recorded) => {
      const f = await commandFixture();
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
      await f.meta.setSetting('worktree.defaults', { root: join(f.scratch, 'worktrees') });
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
        const thread = await f.threads.get(call.params.target.threadId);
        expect(thread?.worktreePath).toBeTruthy();
        return { ok: true, result: { status: 'queued' } };
      });
      const turn = {
        id: randomUUID(),
        intent: { op: 'create', title: 'Build', worktree: true, text: 'Check the build' } as VoiceWorkIntent,
      };
      expect(await f.execute(turn)).toMatchObject({ status: 'unknown', title: 'Build' });
      expect(f.send).not.toHaveBeenCalled();
      expect(await f.execute(turn)).toMatchObject({ status: recorded ? 'done' : 'unknown', title: 'Build' });
      expect(await f.threads.all()).toHaveLength(1);
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2);
      expect(createLost).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledTimes(recorded ? 1 : 0);
      if (recorded) {
        const [row] = await f.threads.all();
        await f.worktrees.handoff(row, { to: 'local', remove: false });
        f.send.mockImplementation(async (_lease, _signal, call) => {
          expect(call.params.target.threadId).toBe(row.id);
          expect((await f.threads.get(row.id))?.worktreePath).toBeNull();
          return { ok: true, result: { status: 'queued' } };
        });
        expect(
          await f.execute({
            id: randomUUID(),
            intent: { op: 'send', target: { kind: 'named', name: 'Build' }, text: 'Check again' },
          }),
        ).toMatchObject({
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
    const f = await fixture();
    const [a, b] = await Promise.all([
      await f.service.create({ ...f.input, title: '  Draft  ' }, f.authority),
      await f.service.create({ ...f.input, title: 'Draft' }, f.authority),
    ]);
    expect(a).toEqual(b);
    expect(await f.threads.all()).toHaveLength(1);
    expect(await f.threads.get(a.threadRef.threadId)).toMatchObject({ title: 'Draft', messageCount: 0, origin: 'app' });
    expect(existsSync(f.sessionPath(a.threadRef.threadId))).toBe(false);
    expect(await f.database.db.prepare('SELECT COUNT(*) AS n FROM thread_events').get()).toEqual({ n: 0 });
    expect(f.listChanged).toHaveBeenCalledOnce();
    expect(f.track).toHaveBeenCalledOnce();
    const preparations = f.createSession.mock.calls.length;
    await f.database.onApplicationShutdown();
    const reopened = await f.open();
    expect(await reopened.service.create({ ...f.input, title: 'Draft' }, f.authority)).toEqual(a);
    expect(f.createSession).toHaveBeenCalledTimes(preparations);
    await expect(reopened.service.create({ ...f.input, title: 'Different' }, f.authority)).rejects.toMatchObject({
      code: 'ID_CONFLICT',
    });
  });

  it('rolls back the draft if journal publication fails and permits exactly one later result', async () => {
    const f = await fixture();
    await f.database.db.exec(`
      CREATE TRIGGER refuse_creation BEFORE INSERT ON voice_work_creations
      BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;
    `);
    await expect(f.service.create(f.input, f.authority)).rejects.toThrow('fixture failure');
    expect(await f.threads.all()).toHaveLength(0);
    expect(f.listChanged).not.toHaveBeenCalled();
    await f.database.db.exec('DROP TRIGGER refuse_creation');
    const created = await f.service.create(f.input, f.authority);
    expect(await f.service.create(f.input, f.authority)).toEqual(created);
    expect(await f.threads.all()).toHaveLength(1);
  });

  it('rechecks an explicit registered target after draft preparation and on replay', async () => {
    const f = await fixture();
    const otherCwd = join(dirname(f.projectRef.cwd), 'other-project');
    mkdirSync(otherCwd);
    await f.meta.touchWorkspace(otherCwd);
    const input = { ...f.input, projectRef: { ...f.projectRef, cwd: otherCwd } };
    f.createSession.mockImplementationOnce(async (cwd, id) => {
      await f.meta.forgetWorkspace(otherCwd);
      return await f.makeDraft(cwd, id);
    });
    await expect(f.service.create(input, f.authority)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await f.threads.all()).toHaveLength(0);
    await f.meta.touchWorkspace(otherCwd);
    const created = await f.service.create(input, f.authority);
    expect((await f.threads.get(created.threadRef.threadId))?.cwd).toBe(otherCwd);
    await f.meta.forgetWorkspace(otherCwd);
    await expect(f.service.create(input, f.authority)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses revoked authority, remote targets, and unsupported explicit model or effort choices', async () => {
    const f = await fixture();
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
      return await f.makeDraft(cwd, id);
    });
    await expect(f.service.create(f.input, f.authority)).rejects.toThrow('fixture revoked');
    expect(await f.threads.all()).toHaveLength(0);
  });

  it('retains a deleted result binding without reviving or replacing the chat', async () => {
    const f = await fixture();
    const created = await f.service.create(f.input, f.authority);
    await f.database.db.prepare('DELETE FROM threads WHERE id = ?').run(created.threadRef.threadId);
    await expect(f.service.create(f.input, f.authority)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.createSession).toHaveBeenCalledOnce();
    expect(await f.threads.all()).toHaveLength(0);
  });
});
