import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import { MetaRepository } from '../db/meta.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { PiSessionService } from '../pi/pi-session.service';
import { sessionMtime } from './session-files';
import { ThreadsService } from './threads.service';

vi.mock('../pi/load-pi', async () => {
  const pi = await import('@earendil-works/pi-coding-agent');
  return { loadPi: () => Promise.resolve(pi) };
});

let base: string;
let project: string;
let scratch: string;
let db: DatabaseService;
let rows: ThreadsRepository;
let meta: MetaRepository;
let sessions: PiSessionService;
let service: ThreadsService;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pk-threads-')));
  project = join(base, 'project');
  scratch = join(base, 'scratch');
  mkdirSync(project);
  mkdirSync(scratch);
  db = new DatabaseService({ dataDir: join(base, 'data') });
  rows = new ThreadsRepository(db);
  meta = new MetaRepository(db);
  const sessionPath = (name: string): string => {
    const path = join(base, `${name}.jsonl`);
    writeFileSync(path, '{}\n');
    return path;
  };
  rows.insertDraft({ id: 'plain', sessionPath: sessionPath('plain'), cwd: project, baseCommit: null });
  rows.insertDraft({
    id: 'replay',
    sessionPath: sessionPath('replay'),
    cwd: scratch,
    baseCommit: null,
    worktree: { path: scratch, branch: 'pi-kit/verify-x', projectCwd: project, base: 'a'.repeat(40) },
  });
  const outcomes = {
    refreshBase: vi.fn(async () => undefined),
    track: vi.fn(async () => undefined),
    headOf: vi.fn(async () => null),
  };
  sessions = new PiSessionService({} as never, {} as never, {} as never);
  service = new ThreadsService(
    rows,
    {} as never,
    meta,
    sessions,
    {} as never,
    {} as never,
    outcomes as never,
    { defaultCwd: project } as never,
  );
});

describe('readSelectedBranch', () => {
  it('reads the selected imported branch, honoring only existing, fresh leaf hints', async () => {
    const sessionPath = join(base, 'import.jsonl');
    const fixture = [
      { type: 'session', version: 3, id: 'imported', cwd: project },
      { type: 'message', id: 'root', parentId: null, message: { role: 'user', content: 'root' } },
      { type: 'message', id: 'left', parentId: 'root', message: { role: 'user', content: 'left' } },
      { type: 'message', id: 'right', parentId: 'root', message: { role: 'user', content: 'right' } },
    ];
    const file = fixture.map((entry) => JSON.stringify(entry)).join('\n');
    writeFileSync(sessionPath, file);
    rows.upsertFromSession({
      id: 'imported',
      sessionPath,
      cwd: project,
      title: undefined,
      preview: 'root',
      parentSessionPath: undefined,
      messageCount: 3,
      createdAt: 1,
      updatedAt: 1,
    });
    const mtime = sessionMtime(sessionPath)!;
    rows.setLeaf('imported', 'left', mtime);
    const before = rows.get('imported');
    await expect(service.readSelectedBranch('imported')).resolves.toEqual({
      entries: fixture.slice(1, 3),
      leafId: 'left',
      path: sessionPath,
      sessionId: 'imported',
    });
    expect(rows.get('imported')).toEqual(before);
    expect(readFileSync(sessionPath, 'utf8')).toBe(file);
    expect(sessions.has('imported')).toBe(false);

    rows.setLeaf('imported', 'left', mtime - 1);
    await expect(service.readSelectedBranch('imported')).resolves.toMatchObject({ leafId: 'right' });
    rows.setLeaf('imported', 'missing', mtime);
    await expect(service.readSelectedBranch('imported')).resolves.toMatchObject({ leafId: 'right' });

    await service.treeSource('imported');
    expect(rows.get('imported')).toMatchObject({ forkCount: 1, forkCountAt: sessionMtime(sessionPath) });
  }, 30_000);

  it('returns an empty draft without touching a missing worktree or creating a session file', async () => {
    const sessionPath = join(base, 'draft.jsonl');
    rows.insertDraft({
      id: 'draft',
      sessionPath,
      cwd: project,
      baseCommit: null,
      worktree: { path: join(base, 'missing'), branch: 'draft', projectCwd: project, base: 'a'.repeat(40) },
    });
    const before = rows.get('draft');
    const open = vi.spyOn(sessions, 'open');
    await expect(service.readSelectedBranch('draft')).resolves.toEqual({ entries: [], leafId: null, path: undefined });
    expect(rows.get('draft')).toEqual(before);
    expect(existsSync(sessionPath)).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('reports a malformed persisted session as HISTORY_CORRUPT', async () => {
    await expect(service.readSelectedBranch('plain')).rejects.toMatchObject({ code: 'HISTORY_CORRUPT' });
  });
});

afterEach(() => {
  db.onApplicationShutdown();
  rmSync(base, { recursive: true, force: true });
});

describe('prepareRun and a verification thread', () => {
  it('lets a verification thread run while its scratch worktree is there, in the worktree', async () => {
    meta.markVerificationThread('replay', 'draft-1');
    const target = await service.prepareRun('replay', project);
    expect(target.cwd).toBe(scratch);
    // The replay's session lives in the scratch worktree itself, so pi's cwd needs no forcing (`inWorktree` says the session is elsewhere).
    expect(target.inWorktree).toBe(false);
  });

  it('refuses to run a verification thread whose worktree is gone: it would fall back to the project’s folder', async () => {
    meta.markVerificationThread('replay', 'draft-1');
    rows.clearWorktree('replay');
    await expect(service.prepareRun('replay', project)).rejects.toThrow(/cannot run again/);
    rmSync(scratch, { recursive: true, force: true });
    await expect(service.prepareRun('replay', project)).rejects.toThrow(/cannot run again/);
  });

  it('still opens it to read: the record can be looked at', async () => {
    meta.markVerificationThread('replay', 'draft-1');
    rows.clearWorktree('replay');
    await expect(service.prepareRun('replay', project, { open: true })).resolves.toMatchObject({
      sessionPath: expect.any(String),
    });
  });

  it('does not touch any other thread: a worktree thread whose worktree was deleted carries on in the project, as says', async () => {
    rows.clearWorktree('replay');
    await expect(service.prepareRun('replay', project)).resolves.toMatchObject({ cwd: project });
    await expect(service.prepareRun('plain', project)).resolves.toMatchObject({ cwd: project });
  });
});
