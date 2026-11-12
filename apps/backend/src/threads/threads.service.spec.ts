import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import { HistoryMetadataRepository } from '../db/history-metadata.repository';
import { MetaRepository } from '../db/meta.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { PiSessionService } from '../pi/pi-session.service';
import { ChatHistoryService } from './chat-history.service';
import { HistoryBudget } from './history-budget';
import { HistoryCursorStore } from './history-cursors';
import { HistorySnapshots } from './history-snapshots';
import { sessionMtime } from './session-files';
import { ThreadsService } from './threads.service';
import { ThreadProtectionTesting } from '../pi/thread-protection.testing';
import { WorkHistorySource } from './work-history-source.service';

vi.mock('../pi/load-pi', async (original) => {
  const pi = await import('@earendil-works/pi-coding-agent');
  return { ...(await original<typeof import('../pi/load-pi')>()), loadPi: () => Promise.resolve(pi) };
});

let base: string;
let project: string;
let scratch: string;
let db: DatabaseService;
let rows: ThreadsRepository;
let meta: MetaRepository;
let sessions: PiSessionService;
let service: ThreadsService;

function historyPort(id: string) {
  const metadata = new HistoryMetadataRepository(db);
  const snapshots = new HistorySnapshots(new HistoryCursorStore(metadata.cursorSigningKey()), () => ({
    identity: 'policy',
    patterns: [],
  }));
  const source = new WorkHistorySource(service, sessions, metadata);
  const instanceId = '7fc915e5-177b-497f-9d7b-2d2e9c6e0093';
  const access = {
    authorize: () => ({ principalId: 'principal', connectionId: 'local', ownerInstanceId: instanceId }),
  };
  return { snapshots, source, access, chatRef: { type: 'work', instanceId, threadId: id } as const };
}

function historyRequest(id: string) {
  const { snapshots, source, access, chatRef } = historyPort(id);
  const history = new ChatHistoryService(snapshots, source);
  return (cursor?: string) =>
    history.get(access, {
      v: 1,
      callId: '3c71b48d-5ca7-4c3e-a9eb-9b3bb48c2bc9',
      op: 'getChatHistory',
      params: { chatRef, selection: { kind: 'all' }, cursor },
    });
}

function linearHistory(id: string) {
  const path = join(base, `${id}.jsonl`);
  const record = (index: number) => ({
    type: 'message',
    id: String(index),
    parentId: index === 1 ? null : String(index - 1),
    message: { role: 'user', content: `stale ${index}` },
  });
  writeFileSync(
    path,
    [{ type: 'session', version: 3, id, cwd: project }, ...Array.from({ length: 55 }, (_, index) => record(index + 1))]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n',
  );
  rows.insertDraft({ id, sessionPath: path, cwd: project, baseCommit: null });
  return { path, record };
}

async function openHistory(id: string, path: string) {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const sessionManager = SessionManager.open(path);
  const spy = vi
    .spyOn(sessions['lifecycle'], 'threads', 'get')
    .mockReturnValue(new Map([[id, { session: { sessionManager, sessionFile: path } }]]) as never);
  return { sessionManager, spy };
}

function duringProjection(action: () => void) {
  const project = WorkHistorySource.prototype.project;
  return vi.spyOn(WorkHistorySource.prototype, 'project').mockImplementationOnce(async function (
    this: WorkHistorySource,
    ...args
  ) {
    const result = project.call(this, ...args);
    await new Promise<void>((resolve) => setImmediate(resolve));
    action();
    return result;
  });
}

function writeAbandonedMedia(path: string, id: string, mebibytes: number): void {
  const chunk = 'A'.repeat(1024 * 1024);
  appendFileSync(
    path,
    `\n{"type":"message","id":"${id}","parentId":"root","message":{"role":"user","content":[{"type":"image","data":"`,
  );
  for (let index = 0; index < mebibytes; index++) appendFileSync(path, chunk);
  appendFileSync(path, '","mimeType":"image/png"}]}}');
}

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
  sessions = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
  service = new ThreadsService(
    rows,
    {} as never,
    meta,
    sessions,
    {} as never,
    {} as never,
    outcomes as never,
    { defaultCwd: project } as never,
    ThreadProtectionTesting.bypass(),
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
      fileIdentity: expect.any(String),
      verifyPersistedPrefix: expect.any(Function),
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

  it('pages a real work branch across an append and invalidates after an identical file replacement', async () => {
    const id = 'history';
    const path = join(base, 'history.jsonl');
    const record = (index: number) => ({
      type: 'message',
      id: String(index),
      parentId: index === 1 ? null : String(index - 1),
      message: { role: 'user', content: `message ${index}` },
    });
    const fixture = [
      { type: 'session', version: 3, id, cwd: project },
      ...Array.from({ length: 55 }, (_, index) => record(index + 1)),
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    writeFileSync(path, fixture);
    rows.insertDraft({ id, sessionPath: path, cwd: project, baseCommit: null });
    const get = historyRequest(id);
    const { nextCursor } = await get();
    expect(nextCursor).toBeDefined();
    appendFileSync(path, '\n' + JSON.stringify(record(56)));
    expect((await get(nextCursor)).items.map((item) => item.id)).toEqual(['51', '52', '53', '54', '55']);
    const replacement = join(base, 'replacement.jsonl');
    writeFileSync(replacement, readFileSync(path));
    renameSync(replacement, path);
    await expect(get(nextCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    expect(sessions.has(id)).toBe(false);
  }, 30_000);

  it('rechecks the persisted prefix of the open SDK branch after a same-inode edit', async () => {
    const id = 'live-history';
    const path = join(base, `${id}.jsonl`);
    const fixture =
      [
        { type: 'session', version: 3, id, cwd: project },
        ...Array.from({ length: 55 }, (_, index) => ({
          type: 'message',
          id: String(index + 1),
          parentId: index === 0 ? null : String(index),
          message: { role: 'user', content: `message ${index + 1}` },
        })),
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n';
    writeFileSync(path, fixture);
    rows.insertDraft({ id, sessionPath: path, cwd: project, baseCommit: null });
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const sessionManager = SessionManager.open(path);
    const noteId = sessionManager.appendCustomMessageEntry('fixture', 'Extension note without details', true);
    expect(Object.hasOwn(sessionManager.getEntry(noteId) ?? {}, 'details')).toBe(true);
    const nestedId = sessionManager.appendCustomMessageEntry(
      'fixture',
      'Extension note with JSON-normalized details',
      true,
      {
        optional: undefined,
        values: [undefined, Infinity, -0, new Date(0)],
        runtimeOnly: () => 'omitted on disk',
        toJSON: 'ordinary JSON data',
        dateWithData: Object.assign(new Date(0), { toJSON: 'plain JSON data' }),
      },
    );
    vi.spyOn(sessions['lifecycle'], 'threads', 'get').mockReturnValue(
      new Map([[id, { session: { sessionManager, sessionFile: path } }]]) as never,
    );
    const get = historyRequest(id);
    const { nextCursor } = await get();
    expect(nextCursor).toBeDefined();
    sessionManager.appendMessage({ role: 'user', content: 'ordinary appended descendant', timestamp: 0 });
    expect((await get(nextCursor)).items.map(({ id }) => id)).toEqual(['51', '52', '53', '54', '55', noteId, nestedId]);
    const inode = statSync(path, { bigint: true }).ino;
    writeFileSync(path, readFileSync(path, 'utf8').replace('message 52', 'deleted 52'));
    expect(statSync(path, { bigint: true }).ino).toBe(inode);
    await expect(get(nextCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED', recovery: 'restartHistory' });
  }, 30_000);

  it.each(['closed', 'open'] as const)(
    'rejects a same-inode prefix edit during %s history projection',
    async (mode) => {
      const id = 'projection-race';
      const { path } = linearHistory(id);
      const live = mode === 'open' ? await openHistory(id, path) : undefined;
      const inode = statSync(path, { bigint: true }).ino;
      const projection = duringProjection(() => {
        if (live) {
          const entry = live.sessionManager.getEntry('1');
          if (entry?.type !== 'message' || entry.message.role !== 'user') throw new Error('Missing fixture entry');
          entry.message.content = 'fresh 1';
        }
        writeFileSync(path, readFileSync(path, 'utf8').replace('stale 1', 'fresh 1'));
        expect(statSync(path, { bigint: true }).ino).toBe(inode);
      });
      try {
        await expect(historyRequest(id)()).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
      } finally {
        projection.mockRestore();
        live?.spy.mockRestore();
      }
    },
    30_000,
  );

  it('allows a descendant appended to the closed branch during projection', async () => {
    const id = 'append-race';
    const { path, record } = linearHistory(id);
    const projection = duringProjection(() => appendFileSync(path, JSON.stringify(record(56)) + '\n'));
    try {
      const get = historyRequest(id);
      const { nextCursor } = await get();
      expect(nextCursor).toBeDefined();
      expect((await get(nextCursor)).items.map(({ id }) => id)).toEqual(['51', '52', '53', '54', '55']);
    } finally {
      projection.mockRestore();
    }
  }, 30_000);

  it('rejects an appended entry selecting a different closed branch during projection', async () => {
    const id = 'switch-race';
    const { path, record } = linearHistory(id);
    const projection = duringProjection(() =>
      appendFileSync(path, JSON.stringify({ ...record(56), parentId: '1' }) + '\n'),
    );
    try {
      await expect(historyRequest(id)()).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    } finally {
      projection.mockRestore();
    }
  }, 30_000);

  it('rejects a live custom toJSON hook without invoking it again', async () => {
    const id = 'custom-hook';
    const { path } = linearHistory(id);
    const { sessionManager, spy } = await openHistory(id, path);
    const toJSON = vi.fn(() => ({ fixture: true }));
    sessionManager.appendCustomMessageEntry(
      'fixture',
      'note',
      true,
      Object.defineProperty({}, 'toJSON', { value: toJSON }),
    );
    expect(toJSON).toHaveBeenCalledTimes(1);
    try {
      const [result] = await Promise.allSettled([historyRequest(id)()]);
      expect(toJSON).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'HISTORY_CORRUPT' } });
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it('revalidates the persisted prefix before finishing a stored-output read after another await', async () => {
    const id = 'finish-race';
    const { path } = linearHistory(id);
    const { snapshots, source, access, chatRef } = historyPort(id);
    const read = await snapshots.open(access, source, chatRef, 'getStoredToolOutput', { entryId: '1' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    writeFileSync(path, readFileSync(path, 'utf8').replace('stale 1', 'fresh 1'));
    await expect(snapshots.finish(read, { offset: 1 })).rejects.toMatchObject({
      code: 'HISTORY_CHANGED',
    });
  }, 30_000);

  it('reads large off-branch media without blocking or transferring it into the selected branch', async () => {
    const id = 'media-history';
    const path = join(base, `${id}.jsonl`);
    const root = { type: 'message', id: 'root', parentId: null, message: { role: 'user', content: 'root' } };
    writeFileSync(
      path,
      `${JSON.stringify({ type: 'session', version: 3, id, cwd: project })}\n${JSON.stringify(root)}`,
    );
    writeAbandonedMedia(path, 'abandoned-first', 65);
    writeAbandonedMedia(path, 'abandoned-second', 34);
    appendFileSync(path, '\n' + JSON.stringify({ ...root, id: 'leaf', parentId: 'root' }));
    rows.insertDraft({ id, sessionPath: path, cwd: project, baseCommit: null });
    const reading = historyRequest(id)();
    const heartbeat = new Promise((resolve) => setImmediate(() => resolve('responsive')));
    await expect(Promise.race([reading, heartbeat])).resolves.toBe('responsive');
    expect((await reading).items.map(({ id }) => id)).toEqual(['root', 'leaf']);

    const source = new WorkHistorySource(service, sessions, new HistoryMetadataRepository(db));
    const shortBudget = new HistoryBudget(10);
    await expect(source.read({ type: 'work', instanceId: 'fixture', threadId: id }, shortBudget)).rejects.toMatchObject(
      { code: 'HISTORY_LIMIT_EXCEEDED' },
    );
  }, 30_000);
});

afterEach(() => {
  db.onApplicationShutdown();
  rmSync(base, { recursive: true, force: true });
});

it('admits no run while or after a thread is deleted, and keeps it Sandboxed and runnable when its worktree cannot be removed', async () => {
  const protection = new ThreadProtectionTesting();
  protection.bindings.set('replay', {
    version: 1,
    mode: 'sandboxed',
    generation: 1,
    experimentalWindowsAccepted: false,
  });
  let refuse!: (error: Error) => void;
  const refreshBase = vi.fn(async () => undefined);
  const refused = new ThreadsService(
    rows,
    { lastRun: () => undefined } as never,
    meta,
    { dispose: vi.fn(), trashSession: vi.fn(() => 'trashed') } as never,
    { listChanged: vi.fn(), gone: vi.fn() } as never,
    { remove: vi.fn(() => new Promise((_, reject) => (refuse = reject))) } as never,
    { refreshBase, track: vi.fn(async () => undefined) } as never,
    { defaultCwd: project } as never,
    protection.service(),
  );
  const removing = refused.remove('replay', 'remove');
  await vi.waitFor(() => expect(refuse).toBeDefined());
  await expect(refused.prepareRun('replay', project, { open: true })).rejects.toThrow('being deleted');
  refuse(new Error('The worktree has uncommitted changes.'));
  await expect(removing).rejects.toThrow('uncommitted changes');
  expect(protection.bindings.get('replay')?.mode).toBe('sandboxed');
  await expect(refused.prepareRun('replay', project, { open: true })).resolves.toBeDefined();

  let based!: () => void;
  refreshBase.mockImplementationOnce(() => new Promise<undefined>((done) => (based = () => done(undefined))));
  const waiting = refused.prepareRun('replay', project, { open: true });
  await vi.waitFor(() => expect(based).toBeDefined());
  await refused.remove('replay', 'keep');
  based();
  await expect(waiting).rejects.toThrow('being deleted');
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
