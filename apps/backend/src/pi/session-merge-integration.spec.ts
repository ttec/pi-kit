import { expect, it, vi } from 'vitest';
vi.mock('./load-pi', () => ({ loadPi: vi.fn() }));
import { loadPi } from './load-pi';
import { PiSessionService } from './pi-session.service';
import * as files from './session-files';

it('keeps reserved copy identity and worktree clone placement in the shared file helpers', async () => {
  const fork = { getSessionId: () => 'reserved', getSessionFile: () => 'fork.jsonl' };
  const source = {
    getHeader: () => ({ cwd: 'worktree' }),
    getLeafId: () => 'leaf',
    createBranchedSession: vi.fn(() => 'clone.jsonl'),
  };
  const clone = { getSessionId: () => 'clone', getCwd: () => 'project' };
  const forkFrom = vi.fn(() => fork);
  const open = vi.fn().mockReturnValueOnce(source).mockReturnValueOnce(clone);
  vi.mocked(loadPi).mockResolvedValue({
    SessionManager: { forkFrom, open, create: () => ({ getSessionDir: () => 'project-sessions' }) },
  } as never);
  const assertCurrent = vi.fn();
  expect(await files.forkSession('source.jsonl', 'project', 'reserved', assertCurrent)).toMatchObject({
    id: 'reserved',
    cwd: 'project',
  });
  expect(forkFrom).toHaveBeenCalledWith('source.jsonl', 'project', undefined, { id: 'reserved' });
  expect(
    await files.cloneSession('source.jsonl', undefined, assertCurrent, {
      expectedCwd: 'worktree',
      projectCwd: 'project',
    }),
  ).toMatchObject({ id: 'clone', cwd: 'project' });
  expect(open).toHaveBeenCalledWith('source.jsonl', 'project-sessions', 'project');
  expect(source.createBranchedSession).toHaveBeenCalledWith('leaf');
  expect(assertCurrent).toHaveBeenCalledTimes(2);
});

it('waits for navigation metadata before changing the SDK leaf and publishes one tree notification', async () => {
  let release!: () => void;
  const bumpGeneration = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const service = new PiSessionService({} as never, {} as never, {} as never, {} as never, { bumpGeneration } as never);
  const session = {
    navigateTree: vi.fn(async () => ({ cancelled: false })),
    sessionManager: { getLeafId: () => 'target' },
  };
  service['lifecycle']['opened'].set('work', { session } as never);
  const changed = vi.fn();
  service.onTreeChanged(changed);
  const navigation = service.navigate('work', 'target');
  expect(service.isNavigatingTree('work')).toBe(true);
  expect(session.navigateTree).not.toHaveBeenCalled();
  await expect(service.navigate('work', 'other')).rejects.toThrow('Wait for the current tree navigation');
  release();
  await navigation;
  expect(session.navigateTree).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledExactlyOnceWith('work');
  expect(service.isNavigatingTree('work')).toBe(false);
});

it('leaves the SDK leaf unchanged when navigation metadata cannot be saved', async () => {
  const service = new PiSessionService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {
      bumpGeneration: async () => {
        throw new Error('storage failed');
      },
    } as never,
  );
  const navigateTree = vi.fn();
  service['lifecycle']['opened'].set('work', { session: { navigateTree } } as never);
  await expect(service.navigate('work', 'target')).rejects.toThrow('storage failed');
  expect(navigateTree).not.toHaveBeenCalled();
  expect(service.isNavigatingTree('work')).toBe(false);
});
