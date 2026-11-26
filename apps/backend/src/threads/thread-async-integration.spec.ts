import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import { ThreadsRepository } from '../db/threads.repository';
import { ThreadsService } from './threads.service';

it('rolls back copied draft publication with its async receipt and persists worktree placement across reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-thread-async-'));
  let database = await DatabaseService.create({ dataDir: dir });
  try {
    let rows = new ThreadsRepository(database);
    const draft = { id: 'copy', sessionPath: join(dir, 'copy.jsonl'), cwd: dir };
    await expect(
      rows.publishCopiedDraft(draft, async () => {
        throw new Error('receipt failed');
      }),
    ).rejects.toThrow('receipt failed');
    expect(await rows.get('copy')).toBeUndefined();
    await rows.publishCopiedDraft(draft, async (id) => {
      await rows.saveDraftWorktree(id, {});
    });
    expect(await rows.startDraftWorktree('copy')).toBe(true);
    expect(await rows.startDraftWorktree('copy')).toBe(false);
    const facts = { path: join(dir, 'worktree'), branch: 'copy', projectCwd: dir, base: 'main' };
    await rows.planDraftWorktree('copy', facts.path);
    await rows.recordDraftWorktreeReady('copy', facts);
    await rows.finishDraftWorktree('copy', join(facts.path, 'copy.jsonl'), facts, 'abc');
    await database.onApplicationShutdown();
    database = await DatabaseService.create({ dataDir: dir });
    rows = new ThreadsRepository(database);
    expect(await rows.get('copy')).toMatchObject({ worktreePath: facts.path, baseCommit: 'abc' });
    expect(await rows.draftWorktree('copy')).toMatchObject({ actual_path: facts.path, planned_path: facts.path });
  } finally {
    await database.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('awaits thread lookup and projected owner state for Voice discovery without opening a session', async () => {
  const row = { id: 'work', cwd: '/project', title: 'Saved title' };
  const sessions = { queue: () => ({ steering: ['queued'], followUp: [] }), open: vi.fn() };
  const state = { activity: 'waiting', lastRun: 'finished', summary: 'Question' };
  const service = new ThreadsService(
    { list: async () => [row], get: async () => row } as never,
    { lastRun: async () => ({ status: 'running' }) } as never,
    {} as never,
    sessions as never,
    {
      lookups: async () => ({ lastRuns: new Map([['work', { status: 'running' }]]) }),
      stateOf: async () => state,
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const chats = await service.voiceWorkChats();
  expect(chats).toEqual([await service.voiceWorkChat('work')]);
  expect(chats[0]).toMatchObject({
    id: 'work',
    summary: 'Question',
    status: { activity: 'waiting', runActive: true, queuedCount: 1 },
  });
  expect(sessions.open).not.toHaveBeenCalled();
});
