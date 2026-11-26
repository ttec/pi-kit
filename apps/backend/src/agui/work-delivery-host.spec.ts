import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../pi/load-pi', () => ({ loadPi: vi.fn() }));
vi.mock('../db/meta.repository', () => ({ MetaRepository: class {} }));
vi.mock('../db/instance.repository', () => ({ InstanceRepository: class {} }));
vi.mock('../db/threads.repository', () => ({ ThreadsRepository: class {} }));
vi.mock('./work-delivery.service', () => ({ WorkDeliveryService: class {} }));

import { loadPi } from '../pi/load-pi';
import { WorkDeliveryHost } from './work-delivery-host';

function fixture() {
  const recover = vi.fn().mockResolvedValue(undefined);
  const rows = { get: vi.fn().mockResolvedValue({ cwd: '/work' }) };
  const meta = { listWorkspaces: vi.fn().mockResolvedValue([{ cwd: '/work' }]) };
  const host = new WorkDeliveryHost(
    { instanceId: 'local' } as never,
    rows as never,
    meta as never,
    { recover } as never,
  );
  return { host, recover, rows, meta };
}

beforeEach(() => {
  vi.mocked(loadPi)
    .mockReset()
    .mockResolvedValue({} as never);
});

it('advertises v2 after normal runtime initialization without enrollment or witness dependencies', async () => {
  const { host, recover } = fixture();
  expect(() => host.assertAvailable()).toThrow();
  await host.onApplicationBootstrap();
  expect(recover).toHaveBeenCalledOnce();
  expect(host.capability()).toMatchObject({ state: 'ready', version: 2 });
  expect(() => host.assertAvailable()).not.toThrow();
});

it('keeps delivery blocked when the installed runtime cannot load', async () => {
  vi.mocked(loadPi).mockRejectedValue(new Error('runtime unavailable'));
  const { host, recover } = fixture();
  await host.onApplicationBootstrap();
  expect(recover).not.toHaveBeenCalled();
  expect(host.capability()).toEqual({ state: 'blocked' });
});

it('does not become available after shutdown while initialization is pending', async () => {
  let loaded!: () => void;
  vi.mocked(loadPi).mockImplementation(() => new Promise((resolve) => (loaded = () => resolve({} as never))));
  const { host, recover } = fixture();
  const startup = host.onApplicationBootstrap();
  host.onModuleDestroy();
  loaded();
  await startup;
  expect(recover).not.toHaveBeenCalled();
  expect(() => host.assertAvailable()).toThrow();
});

it('retains asynchronous local thread and workspace ownership checks', async () => {
  const { host, rows, meta } = fixture();
  expect(await host.ownsWorkTarget({ instanceId: 'remote', threadId: 'work' })).toBe(false);
  expect(rows.get).not.toHaveBeenCalled();
  expect(await host.ownsWorkTarget({ instanceId: 'local', threadId: 'work' })).toBe(true);
  meta.listWorkspaces.mockResolvedValue([]);
  expect(await host.ownsWorkTarget({ instanceId: 'local', threadId: 'work' })).toBe(false);
  rows.get.mockResolvedValue(undefined as never);
  expect(await host.ownsTarget({ instanceId: 'local', threadId: 'missing' })).toBe(false);
});
