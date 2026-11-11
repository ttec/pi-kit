import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import type { ThreadRow } from '../db/threads.repository';
import { VoiceConfirmedActions } from './voice-confirmed-actions.service';
import type { AuthorizedConfirmedVoiceIntent } from './voice-confirmed-intent';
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
    service,
    signal,
    threadRef: { instanceId, threadId: target.id },
    changeSelection: () => {
      current = 'other';
    },
    revoke: () => {
      active = false;
    },
  };
}

describe('confirmed voice work actions', () => {
  it('binds natural confirmation to an immutable host proposal and a distinct turn without playback acknowledgement', async () => {
    const f = fixture();
    const action: AuthorizedConfirmedVoiceIntent = {
      op: 'archive',
      threadRef: { ...f.threadRef },
      disposition: 'keep',
    };
    const proposed = await f.service.proposeAuthorized(
      f.lease,
      f.signal,
      { id: 'request', text: 'Please archive Build API and keep its worktree.' },
      action,
    );
    expect(proposed.status).toBe('confirmationRequired');
    expect(proposed.message).not.toContain('code');
    expect(proposed.pending).toMatchObject({
      originalTurn: { id: 'request', text: 'Please archive Build API and keep its worktree.' },
      intent: { op: 'archive', threadRef: f.threadRef, disposition: 'keep' },
      scope: { thread: 'Build API', project: 'Main', computer: 'Studio', disposition: 'keep' },
    });
    action.threadRef.threadId = 'different';
    action.disposition = 'remove';
    const pending = f.service.pending(f.lease)!;
    expect(pending.intent).toEqual({ op: 'archive', threadRef: f.threadRef, disposition: 'keep' });
    expect(Object.isFrozen(pending.intent.threadRef)).toBe(true);
    await expect(
      f.service.confirmAuthorized(f.lease, f.signal, { id: 'request', text: 'Archive Build API.' }, pending.id),
    ).resolves.toMatchObject({ status: 'stale' });
    await expect(
      f.service.confirmAuthorized(
        f.lease,
        f.signal,
        { id: 'confirmation', text: 'Archive Build API and keep the worktree.' },
        pending.id,
      ),
    ).resolves.toMatchObject({ status: 'done' });
    expect(f.patch).toHaveBeenCalledExactlyOnceWith(
      'thread-1',
      { archived: true, worktree: 'keep' },
      undefined,
      expect.any(Function),
    );
    expect(
      f.db.db.prepare('SELECT instruction_turn_id, confirmation_turn_id, outcome FROM voice_confirmed_actions').all(),
    ).toEqual([{ instruction_turn_id: 'request', confirmation_turn_id: 'confirmation', outcome: 'done' }]);
    expect(f.service.pending(f.lease)).toBeUndefined();
    await expect(
      f.service.confirmAuthorized(f.lease, f.signal, { id: 'replay', text: 'Archive Build API.' }, pending.id),
    ).resolves.toMatchObject({ status: 'stale' });
  });

  it('cancels the exact pending action and rejects changed state, expiry, and old proposals', async () => {
    const f = fixture();
    const propose = async (id: string) =>
      (
        await f.service.proposeAuthorized(
          f.lease,
          f.signal,
          { id, text: 'Delete Build API.' },
          {
            op: 'delete',
            threadRef: f.threadRef,
            disposition: 'keep',
          },
        )
      ).pending!;
    const cancelled = await propose('cancel-request');
    await expect(f.service.cancelAuthorized(f.lease, f.signal, 'cancel-turn', cancelled.id)).resolves.toMatchObject({
      status: 'cancelled',
    });
    expect(f.service.pending(f.lease)).toBeUndefined();
    const changed = await propose('changed-request');
    f.target.title = 'Changed title';
    await expect(
      f.service.confirmAuthorized(f.lease, f.signal, { id: 'changed-confirm', text: 'Delete Build API.' }, changed.id),
    ).resolves.toMatchObject({ status: 'stale' });
    const expiring = await propose('expiry-request');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
    await expect(
      f.service.confirmAuthorized(
        f.lease,
        f.signal,
        { id: 'expired-confirm', text: 'Delete Changed title.' },
        expiring.id,
      ),
    ).resolves.toMatchObject({ status: 'stale' });
    clock.mockRestore();
    const replaced = await propose('old-request');
    await propose('new-request');
    await expect(
      f.service.confirmAuthorized(f.lease, f.signal, { id: 'old-confirm', text: 'Delete Changed title.' }, replaced.id),
    ).resolves.toMatchObject({ status: 'stale' });
    expect(f.remove).not.toHaveBeenCalled();
  });

  it('preserves an unknown outcome and durable single consumption after a confirmed mutation starts', async () => {
    const f = fixture();
    f.remove.mockImplementationOnce(async (_id, _disposition, before) => {
      await before();
      throw new Error('Lost mutation outcome');
    });
    const proposed = await f.service.proposeAuthorized(
      f.lease,
      f.signal,
      { id: 'delete-request', text: 'Delete Build API.' },
      { op: 'delete', threadRef: f.threadRef, disposition: 'keep' },
    );
    const pending = proposed.pending!;
    const confirm = (id: string) =>
      f.service.confirmAuthorized(f.lease, f.signal, { id, text: 'Delete Build API.' }, pending.id);
    const results = await Promise.all([confirm('confirm-a'), confirm('confirm-b')]);
    expect(results.map((result) => result.status).sort()).toEqual(['stale', 'unknown']);
    expect(f.remove).toHaveBeenCalledOnce();
    expect(f.db.db.prepare('SELECT outcome FROM voice_confirmed_actions').all()).toEqual([{ outcome: null }]);
  });

  it('keeps pinned confirmation targets ambiguous when another thread in the same project has the same title', async () => {
    const f = fixture();
    f.rows.push({ ...f.target, id: 'duplicate' });
    await expect(
      f.service.proposeAuthorized(
        f.lease,
        f.signal,
        { id: 'ambiguous-pinned', text: 'Archive Build API.' },
        { op: 'archive', threadRef: f.threadRef, disposition: 'keep' },
      ),
    ).resolves.toMatchObject({ status: 'ambiguous' });
    expect(f.patch).not.toHaveBeenCalled();
    expect(f.service.pending(f.lease)).toBeUndefined();
  });

  it('rejects a changed selection, revoked authority and dirty worktree removal', async () => {
    const f = fixture();
    const propose = (id: string) =>
      f.service.proposeAuthorized(
        f.lease,
        f.signal,
        { id, text: 'Delete Build API and keep the worktree.' },
        { op: 'delete', threadRef: f.threadRef, disposition: 'keep' },
      );
    const selected = await propose('selection');
    f.changeSelection();
    await expect(
      f.service.confirmAuthorized(
        f.lease,
        f.signal,
        { id: 'changed', text: 'Delete Build API and keep the worktree.' },
        selected.pending!.id,
      ),
    ).resolves.toMatchObject({ status: 'stale' });
    f.target.worktreePath = 'some-worktree';
    await expect(
      f.service.proposeAuthorized(
        f.lease,
        f.signal,
        { id: 'dirty', text: 'Delete Build API and remove the worktree.' },
        { op: 'delete', threadRef: f.threadRef, disposition: 'remove' },
      ),
    ).resolves.toMatchObject({ status: 'useApp' });
    const revoked = await propose('revoked');
    f.revoke();
    await expect(
      f.service.confirmAuthorized(
        f.lease,
        f.signal,
        { id: 'after-revoke', text: 'Delete Build API.' },
        revoked.pending!.id,
      ),
    ).resolves.toMatchObject({ status: 'unavailable' });
    expect(f.remove).not.toHaveBeenCalled();
  });

  it('pins branch and Git contents through natural confirmation and refuses an active merge', async () => {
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
    const text = 'Create branch feature/voice in the worktree of Build API.';
    const propose = (id: string) =>
      f.service.proposeAuthorized(
        f.lease,
        f.signal,
        { id, text },
        { op: 'branch', threadRef: f.threadRef, branch: 'feature/voice' },
      );
    const original = await propose('branch');
    expect(original.pending?.scope.branch).toBe('feature/voice');
    writeFileSync(untracked, 'revised draft');
    await expect(
      f.service.confirmAuthorized(f.lease, f.signal, { id: 'stale-branch', text }, original.pending!.id),
    ).resolves.toMatchObject({ status: 'stale' });
    expect(f.createBranch).not.toHaveBeenCalled();
    const revised = await propose('new-branch');
    await expect(
      f.service.confirmAuthorized(f.lease, f.signal, { id: 'confirm-branch', text }, revised.pending!.id),
    ).resolves.toMatchObject({ status: 'done' });
    expect(git('branch', '--show-current')).toBe('feature/voice');
    writeFileSync(join(cwd, '.git', 'MERGE_HEAD'), git('rev-parse', 'HEAD') + '\n');
    await expect(
      f.service.proposeAuthorized(
        f.lease,
        f.signal,
        { id: 'merge', text: 'Merge Build API.' },
        { op: 'merge', threadRef: f.threadRef },
      ),
    ).resolves.toMatchObject({ status: 'useApp' });
  }, 30_000);
});
