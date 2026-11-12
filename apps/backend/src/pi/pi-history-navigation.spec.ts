import { ThreadProtectionTesting } from './thread-protection.testing';
import { expect, it, vi } from 'vitest';
import { PiSessionService } from './pi-session.service';
import { createSessionUi } from './session-ui';

function fixture() {
  let generation = 0;
  const bumpGeneration = vi.fn(() => generation++);
  const service = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass(), { bumpGeneration } as never);
  let leaf = 'current';
  const session = {
    sessionManager: { getLeafId: () => leaf },
    navigateTree: vi.fn(async (target: string) => {
      leaf = target;
      return { cancelled: false };
    }),
    bindExtensions: vi.fn(async (_options: unknown) => undefined),
    subscribe: vi.fn(),
  };
  vi.spyOn(service['lifecycle'], 'get').mockReturnValue({ session } as never);
  return { service, session, bumpGeneration, generation: () => generation };
}

it('counts the app move and extension return through the same pre-mutation hook', async () => {
  const { service, session, generation } = fixture();
  const ui = createSessionUi(
    { createEventBus: () => ({ on: vi.fn() }) } as never,
    'thread',
    service['uiHooks']('thread', '.'),
  );
  await ui.bind(session as never);
  const { commandContextActions } = session.bindExtensions.mock.calls[0][0] as {
    commandContextActions: { navigateTree(target: string): Promise<{ cancelled: boolean }> };
  };
  service.onTreeChanged(() => {
    throw new Error('A UI observer failed');
  });
  await expect(service.navigate('thread', 'elsewhere')).resolves.toMatchObject({ leafId: 'elsewhere' });
  await expect(commandContextActions.navigateTree('current')).resolves.toEqual({ cancelled: false });
  expect(generation()).toBe(2);
  expect(session.sessionManager.getLeafId()).toBe('current');
});

it('refuses to mutate if durable invalidation fails and never clears another active navigation', async () => {
  const { service, session, bumpGeneration } = fixture();
  bumpGeneration.mockImplementationOnce(() => {
    throw new Error('Database write failed');
  });
  await expect(service.navigate('thread', 'elsewhere')).rejects.toThrow('Database write failed');
  expect(session.navigateTree).not.toHaveBeenCalled();
  expect(service.isNavigatingTree('thread')).toBe(false);
  let release!: (value: { cancelled: boolean }) => void;
  session.navigateTree.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const moving = service.navigate('thread', 'elsewhere');
  expect(service.isNavigatingTree('thread')).toBe(true);
  await expect(service.navigate('thread', 'current')).rejects.toThrow(/navigation/);
  expect(service.isNavigatingTree('thread')).toBe(true);
  release({ cancelled: true });
  await expect(moving).resolves.toMatchObject({ cancelled: true });
  expect(service.isNavigatingTree('thread')).toBe(false);
});
