import { ThreadProtectionTesting } from './thread-protection.testing';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiSessionCorruptError, PiSessionService } from './pi-session.service';

const { beforeLoad } = vi.hoisted(() => ({ beforeLoad: vi.fn(async () => undefined) }));
vi.mock('./load-pi', async (original) => {
  const pi = await import('@earendil-works/pi-coding-agent');
  return {
    ...(await original<typeof import('./load-pi')>()),
    loadPi: async () => {
      await beforeLoad();
      return pi;
    },
  };
});

describe('read-only session source', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  function fixtureFile(text: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'pk-history-'));
    dirs.push(dir);
    const path = join(dir, 'fixture.jsonl');
    writeFileSync(path, text);
    return path;
  }

  function pauseSdkLoad(): () => void {
    let release!: () => void;
    beforeLoad.mockReturnValueOnce(
      new Promise<undefined>((resolve) => {
        release = () => resolve(undefined);
      }),
    );
    return release;
  }

  it('clones the exact worktree session into its known project without changing the original', async () => {
    const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
    const path = fixtureFile('');
    const root = dirname(path);
    const worktree = join(root, 'worktree');
    const project = join(root, 'project');
    mkdirSync(worktree);
    mkdirSync(project);
    const timestamp = new Date().toISOString();
    const input = [
      { type: 'session', version: 3, id: 'original', timestamp, cwd: worktree },
      {
        type: 'message',
        id: 'selected',
        parentId: null,
        timestamp,
        message: { role: 'user', content: 'Original task', timestamp: Date.now() },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    writeFileSync(path, input + '\n');
    vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'agent'));
    try {
      const clone = await service.cloneSession(path, undefined, undefined, {
        expectedCwd: worktree,
        projectCwd: project,
      });
      expect(clone).toMatchObject({ cwd: project });
      expect(clone.path).not.toBe(path);
      const [header, message] = readFileSync(clone.path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(header).toMatchObject({ cwd: project, parentSession: path });
      expect(message).toMatchObject({ id: 'selected', message: { content: 'Original task' } });
      expect(readFileSync(path, 'utf8')).toBe(input + '\n');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('prefers the live branch even if a persisted leaf hint exists', async () => {
    const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
    const entries = [
      { type: 'custom', id: 'root', parentId: null },
      { type: 'custom', id: 'live', parentId: 'root' },
    ];
    const sessionManager = { getEntries: () => entries, getLeafId: () => 'live', getSessionId: () => 'session' };
    vi.spyOn(service['lifecycle'], 'threads', 'get').mockReturnValue(
      new Map([['live', { session: { sessionManager, sessionFile: undefined } }]]) as never,
    );

    await expect(service.treeSource('live', 'not-a-session-file', 'root', { readOnly: true })).resolves.toMatchObject({
      leafId: 'live',
      sessionId: 'session',
      entries,
    });
  });

  it('rechecks the live manager after a delayed SDK load', async () => {
    const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
    const path = fixtureFile('invalid session');
    const entries = [{ type: 'custom', id: 'live', parentId: null }];
    const manager = { getEntries: () => entries, getLeafId: () => 'live', getSessionId: () => 'session' };
    const open = vi.spyOn(service['lifecycle'], 'threads', 'get').mockReturnValue(new Map());
    const resume = pauseSdkLoad();
    const reading = service.treeSource('live', path, 'closed', { readOnly: true });
    open.mockReturnValue(new Map([['live', { session: { sessionManager: manager, sessionFile: path } }]]) as never);
    resume();
    await expect(reading).resolves.toEqual({
      path,
      leafId: 'live',
      sessionId: 'session',
      entries,
      fileIdentity: expect.any(String),
      verifyPersistedPrefix: expect.any(Function),
    });
  });

  it('compares a saved hint to the file read after a delayed SDK load', async () => {
    const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
    const initial = [
      { type: 'session', version: 3, id: 'session' },
      { type: 'custom', id: 'saved', parentId: null },
      { type: 'custom', id: 'current', parentId: 'saved' },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    const path = fixtureFile(initial);
    utimesSync(path, 100, 100);
    const leafMtime = Math.floor(statSync(path).mtimeMs);
    const resume = pauseSdkLoad();
    const reading = service.treeSource('closed', path, 'saved', { readOnly: true, leafMtime });
    writeFileSync(path, initial + '\n' + JSON.stringify({ type: 'custom', id: 'latest', parentId: 'current' }));
    utimesSync(path, 200, 200);
    resume();
    await expect(reading).resolves.toMatchObject({ leafId: 'latest' });
  });

  it.each([
    '{"type":"custom","id":"root","parentId":null}',
    '{"type":"custom","id":"root","parentId":null}\n{"type":"session","id":"late","version":3}',
    '{"type":"session","id":42,"version":3}',
    'malformed JSONL',
  ])('rejects a nonempty file whose first parsed entry is not a valid header', async (text) => {
    const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
    const path = fixtureFile(text);
    await expect(service.treeSource('closed', path, undefined, { readOnly: true })).rejects.toBeInstanceOf(
      PiSessionCorruptError,
    );
    await expect(service.treeSource('closed', path)).rejects.toThrow();
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('treats an empty file as a draft without initializing it', async () => {
    const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
    const path = fixtureFile('');
    await expect(service.treeSource('closed', path, undefined, { readOnly: true })).resolves.toEqual({
      entries: [],
      leafId: null,
      path,
      fileIdentity: expect.any(String),
      verifyPersistedPrefix: expect.any(Function),
    });
    expect(statSync(path).size).toBe(0);
  });

  it('accepts the same string header IDs as the persistent manager', async () => {
    const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
    const text = '{"type":"session","id":"","version":3}\n{"type":"custom","id":"root","parentId":null}\n';
    const path = fixtureFile(text);
    const graph = await service.treeSource('closed', path);
    await expect(service.treeSource('closed', path, undefined, { readOnly: true })).resolves.toEqual({
      ...graph,
      sessionId: '',
      fileIdentity: expect.any(String),
      verifyPersistedPrefix: expect.any(Function),
    });
    expect(readFileSync(path, 'utf8')).toBe(text);
  });

  it('reads legacy entries with stable IDs without migrating their file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pk-history-'));
    dirs.push(dir);
    const path = join(dir, 'legacy.jsonl');
    const file = [
      { type: 'session', version: 1, id: 'legacy', cwd: dir },
      { type: 'message', message: { role: 'user', content: 'legacy text' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'legacy reply' }] } },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n');
    writeFileSync(path, file);
    const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());

    const source = await service.treeSource('legacy', path, undefined, { readOnly: true });
    expect(readFileSync(path, 'utf8')).toBe(file);
    expect(source.entries).toHaveLength(2);
    expect(source.sessionId).toBe('legacy');
    expect(source.entries[1].parentId).toBe(source.entries[0].id);
    expect(source.leafId).toBe(source.entries[1].id);
    await expect(service.treeSource('legacy', path, undefined, { readOnly: true })).resolves.toEqual({
      ...source,
      verifyPersistedPrefix: expect.any(Function),
    });

    const graph = await service.treeSource('legacy', path);
    expect(graph.leafId).not.toBe(source.leafId);
    expect(readFileSync(path, 'utf8')).toContain(`"id":"${graph.leafId}"`);
    await expect(service.treeSource('legacy', path, undefined, { readOnly: true })).resolves.toEqual({
      ...graph,
      sessionId: 'legacy',
      fileIdentity: expect.any(String),
      verifyPersistedPrefix: expect.any(Function),
    });
  }, 30_000);
});
