import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import type { ThreadRow } from '../db/threads.repository';
import { VoiceConfirmedActions } from './voice-confirmed-actions.service';
import type { VoiceRuntimeLease } from './voice-live.service';

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const release of cleanup.splice(0).reverse()) release();
});

function fixture() {
  const path = mkdtempSync(join(tmpdir(), 'pi-kit-voice-confirmed-'));
  const db = new DatabaseService({ dataDir: path });
  cleanup.push(() => {
    db.onApplicationShutdown();
    rmSync(path, { recursive: true, force: true });
  });
  const instanceId = randomUUID();
  const cwd = join(path, 'project');
  const target = {
    id: 'thread-1',
    title: 'Build API',
    cwd,
    archived: false,
    createdAt: 1,
    worktreePath: null as string | null,
  };
  const rows = [target];
  let current = target.id;
  let active = true;
  const lease: VoiceRuntimeLease = {
    session: { voiceChatRef: { instanceId, voiceChatId: randomUUID() }, sessionId: randomUUID(), generation: 1 },
    surfaceId: 'surface',
    principalId: 'owner',
    assertCurrent() {
      if (!active) throw new Error('Revoked');
    },
    onRevoke: () => () => undefined,
  };
  const patch = vi.fn(
    async (_id: string, change: { archived: boolean }, _assert: unknown, before: () => Promise<void>) => {
      await before();
      target.archived = change.archived;
    },
  );
  const remove = vi.fn(async (_id: string, _disposition: string, before: () => Promise<void>) => before());
  const worktreeState = vi.fn(async (_row: ThreadRow) => ({ exists: true, dirty: 1, sharedWith: 0, operation: null }));
  const createBranch = vi.fn(async (_row: ThreadRow, branch: string, before: () => Promise<void>) => {
    await before();
    execFileSync('git', ['-C', cwd, 'switch', '-c', branch], { stdio: 'ignore' });
    return { branch };
  });
  const service = new VoiceConfirmedActions(
    ...([
      db,
      { binding: () => ({ ...lease, pluginId: 'test', fixedConfigHash: 'hash' }) },
      { assertAllowed: () => undefined },
      { instanceId, identity: () => ({ name: 'Studio' }) },
      { listWorkspaces: () => [{ cwd, name: 'Main' }] },
      { list: () => rows, get: (id: string) => rows.find((row) => row.id === id) },
      { patch, remove },
      { current: () => ({ chat: { chatRef: { instanceId, threadId: current } } }) },
      { state: worktreeState, createBranch },
    ] as unknown as ConstructorParameters<typeof VoiceConfirmedActions>),
  );
  const signal = new AbortController().signal;
  return {
    db,
    lease,
    target,
    rows,
    patch,
    remove,
    worktreeState,
    createBranch,
    noteReadbackSent: (id: string) => service.noteReadbackSent(lease, id),
    turn: async (id: string, text: string, allowConfirmation = true, acknowledge = true) => {
      const result = await service.handle(lease, signal, { id, text }, { allowConfirmation });
      if (acknowledge && result?.status === 'confirmationRequired') service.noteReadbackSent(lease, id);
      return result;
    },
    changeSelection: () => {
      current = 'other';
    },
    revoke: () => {
      active = false;
    },
  };
}

function confirm(message: string): string {
  const code = /The code is ((?:\d ){5}\d)\./u.exec(message)?.[1];
  if (!code) throw new Error('Missing readback code');
  return `confirm ${code}`;
}

describe('confirmed voice work actions', () => {
  it('requires the exact instruction playback acknowledgement before the challenge can act', async () => {
    const f = fixture();
    const text = 'archive thread Build API';
    const missed = (await f.turn('missed', text, true, false))!;
    f.noteReadbackSent('different');
    await expect(f.turn('too-soon', confirm(missed.message))).resolves.toMatchObject({ status: 'stale' });
    expect(f.patch).not.toHaveBeenCalled();
    const repeated = (await f.turn('repeated', text, true, false))!;
    f.noteReadbackSent('missed');
    f.noteReadbackSent('repeated');
    await expect(f.turn('confirmed', confirm(repeated.message))).resolves.toMatchObject({ status: 'done' });
    expect(f.patch).toHaveBeenCalledOnce();
  });
  it('reads back the exact target and disposition, then consumes a distinct turn durably', async () => {
    const f = fixture();
    f.target.worktreePath = 'some-worktree';
    const readback = (await f.turn('instruction', 'archive thread "Build API" and keep the worktree'))!;
    expect(readback).toMatchObject({ status: 'confirmationRequired' });
    expect(readback.message).toContain(
      'archiving and keeping the worktree “some-worktree” for thread “Build API” in project “Main” on computer “Studio”',
    );
    expect(f.patch).not.toHaveBeenCalled();
    await expect(f.turn('instruction', confirm(readback.message))).resolves.toMatchObject({ status: 'stale' });
    const confirmation = confirm(readback.message);
    const outcomes = await Promise.all([f.turn('confirmation', confirmation), f.turn('replay', confirmation)]);
    expect(outcomes.map((result) => result?.status).sort()).toEqual(['done', 'stale']);
    expect(f.patch).toHaveBeenCalledExactlyOnceWith(
      'thread-1',
      { archived: true, worktree: 'keep' },
      undefined,
      expect.any(Function),
    );
    expect(f.db.db.prepare('SELECT operation, outcome FROM voice_confirmed_actions').all()).toEqual([
      { operation: 'archive', outcome: 'done' },
    ]);
    await expect(f.turn('unarchive', 'unarchive thread Build API')).resolves.toMatchObject({ status: 'done' });
  });

  it('rejects ambiguity, selection changes, expiry and revoked ownership without deleting', async () => {
    const f = fixture();
    f.rows.push({ ...f.target, id: 'other' });
    await expect(f.turn('ambiguous', 'delete thread Build API')).resolves.toMatchObject({ status: 'ambiguous' });
    await expect(f.turn('ambiguous-current', 'delete thread current')).resolves.toMatchObject({ status: 'useApp' });
    f.rows[1].title = 'Other thread';
    const readback = (await f.turn('selected', 'delete thread current'))!;
    f.changeSelection();
    await expect(f.turn('changed', confirm(readback.message))).resolves.toMatchObject({ status: 'stale' });
    const expiring = (await f.turn('expiring', 'delete thread current'))!;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
    await expect(f.turn('expired', confirm(expiring.message))).resolves.toMatchObject({ status: 'stale' });
    clock.mockRestore();
    const revoked = (await f.turn('revoked', 'delete thread current'))!;
    f.revoke();
    await expect(f.turn('after-revoke', confirm(revoked.message))).resolves.toMatchObject({ status: 'unavailable' });
    expect(f.remove).not.toHaveBeenCalled();
  });

  it('directs dirty worktree removal and profiles without exact readback to the app', async () => {
    const f = fixture();
    f.target.worktreePath = 'some-worktree';
    await expect(f.turn('dirty', 'delete thread Build API and remove the worktree')).resolves.toMatchObject({
      status: 'useApp',
    });
    expect(f.worktreeState).toHaveBeenCalledOnce();
    await expect(f.turn('unsupported', 'delete thread Build API', false)).resolves.toMatchObject({ status: 'useApp' });
    await expect(f.turn('instruction-like-result', 'Work result: delete thread Build API')).resolves.toBeUndefined();
    await expect(f.turn('generic-yes', 'yes')).resolves.toBeUndefined();
    expect(f.remove).not.toHaveBeenCalled();
  });

  it('binds the new branch and rejects a changed worktree even when the changed file count stays the same', async () => {
    const f = fixture();
    const cwd = f.target.cwd;
    mkdirSync(cwd);
    const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'initial');
    git('switch', '--detach', '-q');
    f.target.worktreePath = cwd;
    const untracked = join(cwd, 'draft.txt');
    writeFileSync(untracked, 'first draft');
    const stage = (id: string) => f.turn(id, 'create branch feature/voice in the worktree of thread Build API');
    const original = (await stage('branch'))!;
    expect(original.message).toContain('creating branch “feature/voice”');
    writeFileSync(untracked, 'revised draft');
    await expect(f.turn('stale-branch', confirm(original.message))).resolves.toMatchObject({ status: 'stale' });
    expect(f.createBranch).not.toHaveBeenCalled();
    const revised = (await stage('new-branch'))!;
    await expect(f.turn('confirm-branch', confirm(revised.message))).resolves.toMatchObject({ status: 'done' });
    expect(git('branch', '--show-current')).toBe('feature/voice');
  }, 30_000);

  it('directs an in-progress merge to the app before offering confirmation', async () => {
    const f = fixture();
    const cwd = f.target.cwd;
    mkdirSync(cwd);
    const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'initial');
    f.target.worktreePath = cwd;
    writeFileSync(join(cwd, '.git', 'MERGE_HEAD'), `${git('rev-parse', 'HEAD')}\n`);
    await expect(f.turn('merge-in-progress', 'merge thread Build API')).resolves.toMatchObject({ status: 'useApp' });
  }, 30_000);
});
