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
import { ConflictException } from '@nestjs/common';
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

import { ExternalImportsService } from './external-imports.service';
import * as external from './external-sessions';
import * as files from '../pi/session-files';
import { SessionIndex } from '../pi/session-index';

vi.mock('../pi/load-pi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pi/load-pi')>()),
  piResolution: () => ({
    packageDir: join(import.meta.dirname, '../../../../node_modules/@earendil-works/pi-coding-agent'),
  }),
  loadPi: async () => await import('@earendil-works/pi-coding-agent'),
}));

let base: string;
let project: string;
let scratch: string;
let db: DatabaseService;
let rows: ThreadsRepository;
let meta: MetaRepository;
let sessions: PiSessionService;
let service: ThreadsService;

async function historyPort(id: string) {
  const metadata = new HistoryMetadataRepository(db);
  const snapshots = new HistorySnapshots(new HistoryCursorStore(await metadata.cursorSigningKey()), () => ({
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

async function historyRequest(id: string) {
  const { snapshots, source, access, chatRef } = await historyPort(id);
  const history = new ChatHistoryService(snapshots, source);
  return async (cursor?: string) =>
    await history.get(access, {
      v: 1,
      callId: '3c71b48d-5ca7-4c3e-a9eb-9b3bb48c2bc9',
      op: 'getChatHistory',
      params: { chatRef, selection: { kind: 'all' }, cursor },
    });
}

async function linearHistory(id: string) {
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
  await rows.insertDraft({ id, sessionPath: path, cwd: project, baseCommit: null });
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
    const result = await project.call(this, ...args);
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

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pk-threads-')));
  project = join(base, 'project');
  scratch = join(base, 'scratch');
  mkdirSync(project);
  mkdirSync(scratch);
  db = await DatabaseService.create({ dataDir: join(base, 'data') });
  rows = new ThreadsRepository(db);
  meta = new MetaRepository(db);
  const sessionPath = (name: string): string => {
    const path = join(base, `${name}.jsonl`);
    writeFileSync(path, '{}\n');
    return path;
  };
  await rows.insertDraft({ id: 'plain', sessionPath: sessionPath('plain'), cwd: project, baseCommit: null });
  await rows.insertDraft({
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
    await rows.upsertFromSession({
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
    await rows.setLeaf('imported', 'left', mtime);
    const before = await rows.get('imported');
    await expect(service.readSelectedBranch('imported')).resolves.toEqual({
      entries: fixture.slice(1, 3),
      leafId: 'left',
      path: sessionPath,
      sessionId: 'imported',
      fileIdentity: expect.any(String),
      verifyPersistedPrefix: expect.any(Function),
    });
    expect(await rows.get('imported')).toEqual(before);
    expect(readFileSync(sessionPath, 'utf8')).toBe(file);
    expect(sessions.has('imported')).toBe(false);

    await rows.setLeaf('imported', 'left', mtime - 1);
    await expect(service.readSelectedBranch('imported')).resolves.toMatchObject({ leafId: 'right' });
    await rows.setLeaf('imported', 'missing', mtime);
    await expect(service.readSelectedBranch('imported')).resolves.toMatchObject({ leafId: 'right' });

    await service.treeSource('imported');
    expect(await rows.get('imported')).toMatchObject({ forkCount: 1, forkCountAt: sessionMtime(sessionPath) });
  }, 30_000);

  it('returns an empty draft without touching a missing worktree or creating a session file', async () => {
    const sessionPath = join(base, 'draft.jsonl');
    await rows.insertDraft({
      id: 'draft',
      sessionPath,
      cwd: project,
      baseCommit: null,
      worktree: { path: join(base, 'missing'), branch: 'draft', projectCwd: project, base: 'a'.repeat(40) },
    });
    const before = await rows.get('draft');
    const open = vi.spyOn(sessions, 'open');
    await expect(service.readSelectedBranch('draft')).resolves.toEqual({ entries: [], leafId: null, path: undefined });
    expect(await rows.get('draft')).toEqual(before);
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
    await rows.insertDraft({ id, sessionPath: path, cwd: project, baseCommit: null });
    const get = await historyRequest(id);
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
    await rows.insertDraft({ id, sessionPath: path, cwd: project, baseCommit: null });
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
    const get = await historyRequest(id);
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
      const { path } = await linearHistory(id);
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
        await expect((await historyRequest(id))()).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
      } finally {
        projection.mockRestore();
        live?.spy.mockRestore();
      }
    },
    30_000,
  );

  it('allows a descendant appended to the closed branch during projection', async () => {
    const id = 'append-race';
    const { path, record } = await linearHistory(id);
    const projection = duringProjection(() => appendFileSync(path, JSON.stringify(record(56)) + '\n'));
    try {
      const get = await historyRequest(id);
      const { nextCursor } = await get();
      expect(nextCursor).toBeDefined();
      expect((await get(nextCursor)).items.map(({ id }) => id)).toEqual(['51', '52', '53', '54', '55']);
    } finally {
      projection.mockRestore();
    }
  }, 30_000);

  it('rejects an appended entry selecting a different closed branch during projection', async () => {
    const id = 'switch-race';
    const { path, record } = await linearHistory(id);
    const projection = duringProjection(() =>
      appendFileSync(path, JSON.stringify({ ...record(56), parentId: '1' }) + '\n'),
    );
    try {
      await expect((await historyRequest(id))()).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    } finally {
      projection.mockRestore();
    }
  }, 30_000);

  it('rejects a live custom toJSON hook without invoking it again', async () => {
    const id = 'custom-hook';
    const { path } = await linearHistory(id);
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
      const [result] = await Promise.allSettled([(await historyRequest(id))()]);
      expect(toJSON).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'HISTORY_CORRUPT' } });
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it('revalidates the persisted prefix before finishing a stored-output read after another await', async () => {
    const id = 'finish-race';
    const { path } = await linearHistory(id);
    const { snapshots, source, access, chatRef } = await historyPort(id);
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
    await rows.insertDraft({ id, sessionPath: path, cwd: project, baseCommit: null });
    const reading = (await historyRequest(id))();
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

afterEach(async () => {
  vi.restoreAllMocks();
  await db.onApplicationShutdown();
  rmSync(base, { recursive: true, force: true });
});

describe('internal room thread workspace registration', () => {
  beforeEach(() => {
    service = new ThreadsService(
      rows,
      {} as never,
      meta,
      {
        createSession: async (cwd: string, id: string) => ({ id, cwd, path: join(base, `${id}.jsonl`) }),
      } as never,
      { listChanged: vi.fn() } as never,
      {} as never,
      { headOf: async () => null, track: async () => undefined } as never,
      { dataDir: join(base, 'data'), defaultCwd: project } as never,
      ThreadProtectionTesting.bypass(),
    );
    vi.spyOn(service as unknown as { detail(row: unknown): Promise<unknown> }, 'detail').mockResolvedValue({});
  });
  it('retains a real project and its saved settings when creating a consultant there', async () => {
    await meta.touchWorkspace(project);
    await db.db.prepare('UPDATE workspaces SET collapsed = 1, agents_off = 1 WHERE cwd = ?').run(project);
    await service.create(project, 'Room research', undefined, undefined, { internal: true });
    expect(await meta.listWorkspaces()).toEqual([
      expect.objectContaining({ cwd: project, collapsed: true, agentsOff: true }),
    ]);
    await meta.forgetWorkspace(project);
    await service.create(project, 'Another internal chat', undefined, undefined, { internal: true });
    expect(await meta.listWorkspaces()).toEqual([]);
  });
  it('keeps a generated room workspace hidden after passive session reconciliation without hiding an existing owner registration', async () => {
    const cwd = join(base, 'data', 'rooms', 'personal', 'workspace');
    mkdirSync(cwd, { recursive: true });
    await service.create(cwd, 'Room lead', undefined, undefined, { internal: true });
    await meta.touchWorkspace(cwd, Date.now(), { passive: true });
    expect(await meta.listWorkspaces()).toEqual([]);
    await meta.touchWorkspace(cwd);
    await service.create(cwd, 'Room consultant', undefined, undefined, { internal: true });
    expect(await meta.listWorkspaces()).toEqual([expect.objectContaining({ cwd })]);
  });
});

describe('external imports', () => {
  const writeHistory = vi.fn();
  let snapshot: external.ExternalSnapshot;
  let imports: ExternalImportsService;

  beforeEach(async () => {
    snapshot = {
      key: external.fingerprint('source'),
      source: 'claude-code',
      nativeId: 'original',
      title: 'Original chat',
      updatedAt: 1,
      fingerprint: external.fingerprint('first'),
      messages: [{ role: 'user', text: 'Original context', timestamp: 1 }],
    };
    vi.spyOn(external, 'discoverExternalSessions').mockImplementation(async () => ({
      sessions: [snapshot],
      unavailable: [],
      skipped: 0,
    }));
    let count = 0;
    writeHistory.mockReset().mockImplementation(async () => {
      const id = `copy-${++count}`;
      const path = join(base, `${id}.jsonl`);
      writeFileSync(path, '{}\n');
      return { id, path, cwd: project };
    });
    service = new ThreadsService(
      rows,
      { lastRun: () => undefined } as never,
      meta,
      { importHistory: writeHistory, dispose: () => undefined, trashSession: () => 'trash' } as never,
      {
        stateOf: () => ({ activity: 'idle', lastRun: null }),
        gone: () => undefined,
        listChanged: () => undefined,
      } as never,
      { describe: () => undefined } as never,
      { headOf: async () => null } as never,
      { defaultCwd: project } as never,
      ThreadProtectionTesting.bypass(),
    );
    vi.spyOn(service, 'reconcile').mockResolvedValue();
    imports = new ExternalImportsService(service, meta, { importHistory: writeHistory } as never);
  });

  it('deduplicates simultaneous and repeated imports while leaving native pi parent paths empty', async () => {
    const request = { key: snapshot.key, fingerprint: snapshot.fingerprint };
    const [first, concurrent] = await Promise.all([
      await imports.importSession(project, request),
      await imports.importSession(project, request),
    ]);
    expect(concurrent.id).toBe(first.id);
    expect((await imports.importSession(project, request)).id).toBe(first.id);
    expect(writeHistory).toHaveBeenCalledTimes(1);
    expect((await rows.get(first.id))?.parentSessionPath).toBeNull();
    expect((await imports.discover(project)).sessions[0]).toMatchObject({
      status: 'imported',
      importedThreadId: first.id,
    });
  });

  it('creates another snapshot for changed history, and rejects a stale review without writing anything', async () => {
    const first = await imports.importSession(project, { key: snapshot.key, fingerprint: snapshot.fingerprint });
    const previous = snapshot.fingerprint;
    snapshot = {
      ...snapshot,
      fingerprint: external.fingerprint('second'),
      messages: [...snapshot.messages, { role: 'assistant', text: 'More source work', timestamp: 2 }],
    };
    expect((await imports.discover(project)).sessions[0].status).toBe('changed');
    await expect(
      imports.importSession(project, { key: snapshot.key, fingerprint: external.fingerprint('stale') }),
    ).rejects.toThrow('changed');
    expect(writeHistory).toHaveBeenCalledTimes(1);
    const second = await imports.importSession(project, { key: snapshot.key, fingerprint: snapshot.fingerprint });
    expect(second.id).not.toBe(first.id);
    expect(await rows.get(first.id)).toBeDefined();
    expect((await imports.importSession(project, { key: snapshot.key, fingerprint: previous })).id).toBe(first.id);
    expect(writeHistory).toHaveBeenCalledTimes(2);
  });

  it('offers a deleted copy as new and recreates it on request', async () => {
    const request = { key: snapshot.key, fingerprint: snapshot.fingerprint };
    const first = await imports.importSession(project, request);
    await rows.delete(first.id);
    expect((await imports.discover(project)).sessions[0].status).toBe('new');
    const original = snapshot;
    snapshot = { ...snapshot, fingerprint: external.fingerprint('continued') };
    expect((await imports.discover(project)).sessions[0].status).toBe('new');
    snapshot = original;
    expect((await imports.importSession(project, request)).id).not.toBe(first.id);
    expect(writeHistory).toHaveBeenCalledTimes(2);
  });

  it('forgets what a deleted thread imported and keeps the other copies', async () => {
    const first = await imports.importSession(project, { key: snapshot.key, fingerprint: snapshot.fingerprint });
    snapshot = {
      ...snapshot,
      fingerprint: external.fingerprint('second'),
      messages: [...snapshot.messages, { role: 'assistant', text: 'More source work', timestamp: 2 }],
    };
    const second = await imports.importSession(project, { key: snapshot.key, fingerprint: snapshot.fingerprint });
    const owners = async () =>
      Object.values((await meta.getSetting('imports')) as Record<string, Record<string, string>>).flatMap((versions) =>
        Object.values(versions),
      );
    expect(new Set(await owners())).toEqual(new Set([first.id, second.id]));
    await service.remove(first.id);
    expect(new Set(await owners())).toEqual(new Set([second.id]));
    await service.remove(second.id);
    expect(await meta.allSettings()).not.toHaveProperty('imports');
  });

  it('answers a Codex source that changed or cannot be read with a conflict', async () => {
    snapshot = { ...snapshot, source: 'codex', messages: [] };
    vi.spyOn(external, 'loadCodexSnapshot').mockRejectedValue(new Error('Codex session reader timed out.'));
    await expect(
      imports.importSession(project, { key: snapshot.key, fingerprint: snapshot.fingerprint }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(writeHistory).not.toHaveBeenCalled();
  });

  it('reuses identical normalized history after a metadata-only source change', async () => {
    const first = await imports.importSession(project, { key: snapshot.key, fingerprint: snapshot.fingerprint });
    snapshot = { ...snapshot, fingerprint: external.fingerprint('metadata-change') };
    const second = await imports.importSession(project, { key: snapshot.key, fingerprint: snapshot.fingerprint });
    expect(second.id).toBe(first.id);
    expect(writeHistory).toHaveBeenCalledTimes(1);
    expect((await imports.discover(project)).sessions[0].status).toBe('imported');
  });

  it('adopts a real pi file even when reconciliation indexes it before adoption completes', async () => {
    await rows.delete('plain');
    await rows.delete('replay');
    const index = new SessionIndex(() => join(base, 'pi'));
    const importHistory = async (
      cwd: string,
      title: string,
      messages: external.ImportedMessage[],
      origin: Record<string, unknown>,
    ) => await files.importHistory(cwd, title, messages, origin, join(base, 'pi', 'project'));
    service = new ThreadsService(
      rows,
      {} as never,
      meta,
      {
        scanSessions: async () => await index.scan(),
        has: () => false,
        treeSource: async (_id: string, path: string) => await files.readSession(path),
        modelWindow: async () => undefined,
      } as never,
      { stateOf: () => ({ activity: 'idle', lastRun: null }), listChanged: vi.fn(), touchAll: vi.fn() } as never,
      { describe: () => undefined, sweep: async () => undefined } as never,
      {
        headOf: async () => {
          await service.reconcile();
          return null;
        },
        estimateBases: async () => undefined,
      } as never,
      { defaultCwd: project } as never,
      ThreadProtectionTesting.bypass(),
    );
    imports = new ExternalImportsService(service, meta, { importHistory } as never);
    const request = { key: snapshot.key, fingerprint: snapshot.fingerprint };
    const imported = await imports.importSession(project, request);
    expect(await rows.all()).toHaveLength(1);
    expect(await rows.get(imported.id)).toMatchObject({
      title: 'Original chat',
      messageCount: 1,
      parentSessionPath: null,
      origin: 'app',
    });
    expect((await imports.importSession(project, request)).id).toBe(imported.id);
    expect((await imports.discover(project)).sessions[0].status).toBe('imported');
  });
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
    await meta.markVerificationThread('replay', 'draft-1');
    const target = await service.prepareRun('replay', project);
    expect(target.cwd).toBe(scratch);
    // The replay's session lives in the scratch worktree itself, so pi's cwd needs no forcing (`inWorktree` says the session is elsewhere).
    expect(target.inWorktree).toBe(false);
  });

  it('refuses to run a verification thread whose worktree is gone: it would fall back to the projectâ€™s folder', async () => {
    await meta.markVerificationThread('replay', 'draft-1');
    await rows.clearWorktree('replay');
    await expect(service.prepareRun('replay', project)).rejects.toThrow(/cannot run again/);
    rmSync(scratch, { recursive: true, force: true });
    await expect(service.prepareRun('replay', project)).rejects.toThrow(/cannot run again/);
  });

  it('still opens it to read: the record can be looked at', async () => {
    await meta.markVerificationThread('replay', 'draft-1');
    await rows.clearWorktree('replay');
    await expect(service.prepareRun('replay', project, { open: true })).resolves.toMatchObject({
      sessionPath: expect.any(String),
    });
  });

  it('does not touch any other thread: a worktree thread whose worktree was deleted carries on in the project, as says', async () => {
    await rows.clearWorktree('replay');
    await expect(service.prepareRun('replay', project)).resolves.toMatchObject({ cwd: project });
    await expect(service.prepareRun('plain', project)).resolves.toMatchObject({ cwd: project });
  });
});

describe('session opening', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => (resolve = done));
    return { promise, resolve };
  };
  let protection: ReturnType<ThreadProtectionTesting['service']>;
  let refreshBase: ReturnType<typeof vi.fn>;
  let open: ReturnType<typeof vi.fn>;
  let release: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    protection = ThreadProtectionTesting.bypass();
    refreshBase = vi.fn(async () => undefined);
    open = vi.fn(async () => ({ threadId: 'plain' }));
    release = vi.spyOn(protection, 'release').mockResolvedValue();
    service = new ThreadsService(
      rows,
      { lastRun: () => undefined } as never,
      meta,
      { open, dispose: vi.fn(), trashSession: () => 'trash', isBusy: () => false } as never,
      { gone: vi.fn(), listChanged: vi.fn() } as never,
      {} as never,
      { refreshBase, track: async () => undefined } as never,
      { defaultCwd: project } as never,
      protection,
    );
  });

  it('shares preparation and session creation for concurrent cold opens, but caches no settled info', async () => {
    const preparation = deferred();
    const opening = deferred();
    refreshBase.mockImplementation(() => preparation.promise);
    open.mockImplementation(async () => {
      await opening.promise;
      return { threadId: 'plain' };
    });
    const lookups = vi.spyOn((service as unknown as { openingSessions: Map<string, unknown> }).openingSessions, 'get');
    const first = service.openSession('plain');
    const second = service.openSession('plain');
    await vi.waitFor(() => expect(refreshBase).toHaveBeenCalledTimes(1));
    expect(open).not.toHaveBeenCalled();
    preparation.resolve();
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    const third = service.openSession('plain');
    await vi.waitFor(() => expect(lookups).toHaveBeenCalledTimes(3));
    expect(refreshBase).toHaveBeenCalledTimes(1);
    opening.resolve();
    const infos = await Promise.all([first, second, third]);
    expect(infos[0]).toBe(infos[1]);
    expect(infos[0]).toBe(infos[2]);
    await service.openSession('plain');
    expect(refreshBase).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it.each(['preparation', 'opening'])('clears a failed %s so another request can retry', async (phase) => {
    const failure = deferred();
    const mock = phase === 'preparation' ? refreshBase : open;
    mock.mockImplementationOnce(async () => {
      await failure.promise;
      throw new Error('open failed');
    });
    const attempts = Promise.allSettled([service.openSession('plain'), service.openSession('plain')]);
    failure.resolve();
    expect(await attempts).toEqual([
      { status: 'rejected', reason: expect.objectContaining({ message: 'open failed' }) },
      { status: 'rejected', reason: expect.objectContaining({ message: 'open failed' }) },
    ]);
    await expect(service.openSession('plain')).resolves.toMatchObject({ threadId: 'plain' });
    expect(refreshBase).toHaveBeenCalledTimes(2);
  });

  it('rejects joiners during deletion and prevents a prepared open from resurrecting a deleted draft', async () => {
    const preparation = deferred();
    const deleting = deferred();
    refreshBase.mockImplementation(() => preparation.promise);
    release.mockImplementation(() => deleting.promise);
    const attempts = Promise.allSettled([service.openSession('plain'), service.openSession('plain')]);
    const removal = service.remove('plain');
    await expect(service.openSession('plain')).rejects.toThrow('being deleted');
    deleting.resolve();
    await removal;
    preparation.resolve();
    expect((await attempts).every((result) => result.status === 'rejected')).toBe(true);
    expect(open).not.toHaveBeenCalled();
    await expect(service.openSession('plain')).rejects.toThrow('plain');
  });

  it('does not return shared info if deletion completes while session creation waits', async () => {
    const opening = deferred();
    open.mockImplementation(async () => {
      await opening.promise;
      return { threadId: 'plain' };
    });
    const attempt = service.openSession('plain');
    const result = Promise.allSettled([attempt]);
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    await service.remove('plain');
    opening.resolve();
    expect((await result)[0]).toMatchObject({ status: 'rejected' });
    expect(await rows.get('plain')).toBeUndefined();
  });

  it('admits every joiner and rejects a protection generation change during preparation', async () => {
    const preparation = deferred();
    refreshBase.mockImplementation(() => preparation.promise);
    const attempts = Promise.allSettled([service.openSession('plain'), service.openSession('plain')]);
    await vi.waitFor(() => expect(refreshBase).toHaveBeenCalledTimes(1));
    const admission = vi.spyOn(protection, 'assertAdmitted').mockImplementation(() => {
      throw new ConflictException('changing protection');
    });
    await expect(service.openSession('plain')).rejects.toThrow('changing protection');
    admission.mockRestore();
    vi.spyOn(protection, 'binding').mockResolvedValue({
      version: 1,
      mode: 'bypass',
      generation: 1,
      experimentalWindowsAccepted: false,
    });
    preparation.resolve();
    expect((await attempts).every((result) => result.status === 'rejected')).toBe(true);
    await expect(service.openSession('plain')).resolves.toMatchObject({ threadId: 'plain' });
    // Even an already-open thread must still pass admission.
    vi.spyOn(protection, 'assertAdmitted').mockImplementation(() => {
      throw new ConflictException('changing protection');
    });
    await expect(service.openSession('plain')).rejects.toThrow('changing protection');
    expect(open).toHaveBeenCalledTimes(2);
  });
});

describe('reconcile timing diagnostics', () => {
  it.each([
    [50, false],
    [1500, true],
  ] as const)('keeps an unchanged %i ms pass quiet unless slow', async (elapsed, shouldLog) => {
    const { Logger } = await import('@nestjs/common');
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const timed = new ThreadsService(
      { all: () => [] } as never,
      {} as never,
      {} as never,
      { scanSessions: async () => ({ all: [], changed: [], read: 0 }) } as never,
      {
        touchAll: () => {
          now = elapsed;
        },
      } as never,
      { sweep: async () => undefined } as never,
      { estimateBases: async () => undefined } as never,
      { defaultCwd: project } as never,
      ThreadProtectionTesting.bypass(),
    );
    try {
      await timed.reconcile();
      expect(log).toHaveBeenCalledTimes(shouldLog ? 1 : 0);
      if (shouldLog) expect(log).toHaveBeenCalledWith(expect.stringContaining('status 1500 ms; read 0'));
    } finally {
      clock.mockRestore();
      debug.mockRestore();
      log.mockRestore();
    }
  });

  it('logs completion only after measuring and status push, with all phase durations', async () => {
    const { Logger } = await import('@nestjs/common');
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    let finishMeasure!: () => void;
    const status = {
      listChanged: vi.fn(),
      touchAll: vi.fn(() => {
        now = 75;
        expect(log).not.toHaveBeenCalled();
      }),
    };
    const timed = new ThreadsService(
      {
        all: () => {
          now = 30;
          return [];
        },
      } as never,
      {} as never,
      {} as never,
      {
        scanSessions: async () => {
          now = 10;
          return { all: [], changed: [], read: 1 };
        },
      } as never,
      status as never,
      { sweep: async () => undefined } as never,
      { estimateBases: async () => undefined } as never,
      { defaultCwd: project } as never,
      ThreadProtectionTesting.bypass(),
    );
    const measure = vi
      .spyOn(timed as unknown as { refreshForkCountsAndContexts(): Promise<void> }, 'refreshForkCountsAndContexts')
      .mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishMeasure = resolve;
          }),
      );
    try {
      const pending = timed.reconcile();
      await vi.waitFor(() => expect(measure).toHaveBeenCalledOnce());
      expect(log).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith('Reconcile upsert end (20 ms); measure begin');
      now = 70;
      finishMeasure();
      await pending;
      expect(status.touchAll).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith(
        'Reconciled 0 sessions in 75 ms (scan 10, upsert 20, measure 40, status 5 ms; read 1, +0, -0)',
      );
      expect(debug).toHaveBeenCalledWith('Reconcile status end (5 ms); complete (75 ms)');
    } finally {
      finishMeasure?.();
      measure.mockRestore();
      clock.mockRestore();
      debug.mockRestore();
      log.mockRestore();
    }
  });
});
