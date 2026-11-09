import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemorySecretStore } from '@pi-kit/secret-store';
import { afterEach, expect, it, vi } from 'vitest';
import { SecretsService } from './secrets.service';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pk-voice-secret-'));
  dirs.push(dataDir);
  const store = new MemorySecretStore();
  const getSetting = vi.fn(() => true);
  const service = new SecretsService(store, { dataDir }, {} as never, { getSetting } as never);
  return { service, store, getSetting };
}

it.each(['disabled', 'unavailable', 'locked', 'denied', 'failed'] as const)(
  'refuses voice writes when storage is %s without fallback or value-bearing errors',
  async (state) => {
    const { service, store, getSetting } = setup();
    if (state === 'disabled') getSetting.mockReturnValue(false);
    if (state === 'unavailable') vi.spyOn(store, 'available').mockReturnValue(false);
    if (state === 'locked' || state === 'denied' || state === 'failed')
      Object.assign(store, { accessStatus: () => ({ state, reason: 'native-private-detail' }) });
    const write = vi.spyOn(store, 'set');
    const legacy = vi.spyOn(service, 'keep');
    await expect(
      service.writeVoiceVersion('voice-credential-' + randomUUID(), 'fixture-private-value'),
    ).rejects.toThrow('Secure credential storage failed.');
    expect(write).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  },
);

it('does not read values when writing and permits explicit identity reads only', async () => {
  const { service, store } = setup();
  const read = vi.spyOn(store, 'get');
  const account = 'voice-credential-' + randomUUID();
  await service.writeVoiceVersion(account, 'fixture-value');
  expect(read).not.toHaveBeenCalled();
  await expect(service.readVoiceIdentityKey(account)).rejects.toThrow('Secure operation identity is unavailable.');
  expect(read).not.toHaveBeenCalled();
  await expect(service.writeVoiceVersion('provider-account', 'fixture-value')).rejects.toThrow();
  await expect(service.deleteVoiceVersion('provider-account')).rejects.toThrow();
  const identity = 'voice-identity-' + randomUUID();
  await service.writeVoiceVersion(identity, 'a'.repeat(64));
  expect(await service.readVoiceIdentityKey(identity)).toBe('a'.repeat(64));
});

it('sanitizes native exceptions without retaining their secret-bearing causes', async () => {
  const { service, store } = setup();
  vi.spyOn(store, 'set').mockImplementation(() => {
    throw new Error('native failure with fixture-private-value');
  });
  const error = await service
    .writeVoiceVersion('voice-credential-' + randomUUID(), 'fixture-private-value')
    .catch((failure: unknown) => failure);
  expect(String(error)).toBe('Error: Secure credential storage failed.');
  expect((error as Error).cause).toBeUndefined();
});
