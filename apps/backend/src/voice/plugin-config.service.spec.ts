import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate as waitForCallbacks } from 'node:timers/promises';
import { MemorySecretStore } from '@pi-kit/secret-store';
import type { VoicePluginSecretStatus } from '@pi-kit/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { PluginConfigRepository } from '../db/plugin-config.repository';
import { VoiceChatsRepository } from '../db/voice-chats.repository';
import { SecretsService } from '../secrets/secrets.service';
import { PluginConfigService } from './plugin-config.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceChatsService } from './voice-chats.service';

const dispose: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of dispose.splice(0).reverse()) await cleanup();
});
const canonical = z.strictObject({
  profileId: z.literal('fake'),
  fixedConfig: z.strictObject({ model: z.string(), credentialSlot: z.literal('speech') }),
  mutableConfig: z.strictObject({ voice: z.string() }),
});

async function setup(directory?: string, store = new MemorySecretStore()) {
  const dir = directory ?? mkdtempSync(join(tmpdir(), 'pk-plugin-config-'));
  if (!directory) dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  const database = await DatabaseService.create({ dataDir: dir });
  dispose.push(async () => await database.onApplicationShutdown());
  const instance = new InstanceRepository(database);
  const meta = new MetaRepository(database);
  const chats = new VoiceChatsService(new VoiceChatsRepository(database), instance, meta);
  const secrets = new SecretsService(store, { dataDir: dir }, meta);
  const repository = new PluginConfigRepository(database);
  const registry = new VoicePluginRegistry();
  let defaultModel = 'model-one';
  const normalize = vi.fn((input: unknown, _status: VoicePluginSecretStatus) =>
    z
      .strictObject({
        profileId: z.literal('fake'),
        fixedConfig: canonical.shape.fixedConfig.default({ model: defaultModel, credentialSlot: 'speech' }),
        mutableConfig: canonical.shape.mutableConfig.default({ voice: 'voice-one' }),
      })
      .parse(input),
  );
  registry.register(
    {
      pluginId: 'fake-plugin',
      pluginVersion: '1',
      settingsResourceId: 'fake-editor',
      profiles: [
        {
          profileId: 'fake',
          configSchemaVersion: 1,
          candidateSchemaId: 'FakeCandidate',
          canonicalSchemaId: 'FakeCanonical',
        },
      ],
    },
    [{ profileId: 'fake', configSchemaVersion: 1, secretSlots: ['speech'], normalize, canonicalSchema: canonical }],
  );
  const service = new PluginConfigService(registry, chats, repository, secrets);
  const common = {
    dialogId: randomUUID(),
    pluginId: 'fake-plugin',
    profileId: 'fake',
    configSchemaVersion: 1,
    uiLanguage: 'en' as const,
  };
  const create = async (extra = {}) =>
    await service.open({
      ...common,
      dialogId: randomUUID(),
      scope: 'voiceChat',
      mode: 'create',
      createId: randomUUID(),
      projectRef: { instanceId: instance.instanceId, cwd: '/project' },
      title: 'Voice',
      ...extra,
    });
  return {
    dir,
    store,
    database,
    instance,
    repository,
    registry,
    service,
    secrets,
    chats,
    common,
    create,
    normalize,
    changeDefault: () => {
      defaultModel = 'model-two';
    },
  };
}

function candidate(
  dialog: { dialogId: string },
  config: unknown = { profileId: 'fake' },
  action: unknown = { action: 'keep' },
) {
  return {
    v: 1,
    dialogId: dialog.dialogId,
    messageId: randomUUID(),
    type: 'candidate',
    payload: { config, secretChanges: { speech: action } },
  };
}

it('normalizes once, persists canonical snapshots, and never reads credentials while opening', async () => {
  const f = await setup();
  const read = vi.spyOn(f.store, 'get');
  const dialog = await f.create();
  const request = candidate(dialog);
  const saved = await f.service.save(dialog, request);
  expect(saved.reply.type).toBe('saved');
  expect(f.normalize).toHaveBeenCalledTimes(1);
  expect(await f.service.save(dialog, request)).toEqual(saved);
  expect(f.normalize).toHaveBeenCalledTimes(1);
  f.changeDefault();
  expect((await f.chats.getConfig(saved.voiceChatRef!))?.fixedConfig.model).toBe('model-one');
  const edit = await f.service.open({
    ...f.common,
    scope: 'voiceChat',
    mode: 'edit',
    voiceChatRef: saved.voiceChatRef!,
    expectedRevision: 0,
  });
  expect(edit.init.payload.secretStatus).toEqual({ speech: 'missing' });
  expect(read).not.toHaveBeenCalled();
  expect((await f.service.save(edit, candidate(edit))).reply.type).toBe('saveFailed');
  expect(f.normalize).toHaveBeenCalledTimes(1);
});

it('rejects malformed canonical results, forged bindings and unknown or omitted secret slots', async () => {
  const f = await setup();
  const dialog = await f.create();
  const message = candidate(dialog);
  expect((await f.service.save({ ...dialog }, message)).reply.type).toBe('saveFailed');
  expect((await f.service.save(dialog, { ...message, dialogId: randomUUID() })).reply.type).toBe('saveFailed');
  expect(
    (await f.service.save(dialog, { ...message, payload: { ...message.payload, secretChanges: {} } })).reply.type,
  ).toBe('saveFailed');
  expect(
    (
      await f.service.save(dialog, {
        ...message,
        payload: { ...message.payload, secretChanges: { other: { action: 'clear' } } },
      })
    ).reply.type,
  ).toBe('saveFailed');
  f.normalize.mockReturnValueOnce({
    profileId: 'fake',
    fixedConfig: { model: 'm', credentialSlot: 'speech' },
    mutableConfig: { voice: 'v' },
    unexpected: true,
  } as never);
  expect((await f.service.save(dialog, candidate(dialog))).reply.type).toBe('saveFailed');
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 0 });
});

it('binds retry identity to replacement values, returns only statuses, and retains it after restart', async () => {
  const f = await setup();
  const dialog = await f.create();
  const request = candidate(dialog, undefined, { action: 'replace', value: 'private-value-one' });
  const saved = await f.service.save(dialog, request);
  expect(saved.reply.type).toBe('saved');
  expect(JSON.stringify(saved)).not.toContain('private-value');
  expect(await f.service.save(dialog, request)).toEqual(saved);
  expect(
    (
      await f.service.save(dialog, {
        ...request,
        payload: { ...request.payload, secretChanges: { speech: { action: 'replace', value: 'private-value-two' } } },
      })
    ).reply.type,
  ).toBe('saveFailed');
  const rows = await f.database.db.prepare('SELECT * FROM voice_config_operations').all();
  expect(JSON.stringify(rows)).not.toContain('private-value');
  const second = await setup(f.dir, f.store);
  const restored = await second.service.open(f.service.binding(dialog));
  expect(await second.service.save(restored, request)).toEqual(saved);
  expect(second.normalize).not.toHaveBeenCalled();
});

it('fails closed on credential denial and keeps legacy keep behavior separate', async () => {
  const f = await setup();
  const keep = vi.spyOn(f.secrets, 'keep');
  vi.spyOn(f.store, 'set').mockImplementation(() => {
    throw new Error('denied private-value');
  });
  const dialog = await f.create();
  const result = await f.service.save(
    dialog,
    candidate(dialog, undefined, { action: 'replace', value: 'private-value' }),
  );
  expect(result.reply.type).toBe('saveFailed');
  expect(JSON.stringify(result)).not.toContain('private-value');
  expect(keep).not.toHaveBeenCalled();
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 0 });
});

it('seeds defaults references without reading credentials and isolates later rotations', async () => {
  const f = await setup();
  const defaults = await f.service.open({ ...f.common, scope: 'pluginDefaults', mode: 'edit', expectedRevision: 0 });
  expect(
    (await f.service.save(defaults, candidate(defaults, undefined, { action: 'replace', value: 'default-secret' })))
      .reply.type,
  ).toBe('saved');
  const read = vi.spyOn(f.store, 'get');
  const chat = await f.create({ defaultsRevision: 1 });
  const saved = await f.service.save(chat, candidate(chat, chat.init.payload.values));
  expect(saved.reply.type).toBe('saved');
  expect(read).not.toHaveBeenCalled();
  const stale = await f.create({ defaultsRevision: 1 });
  const edit = await f.service.open({
    ...f.common,
    dialogId: randomUUID(),
    scope: 'pluginDefaults',
    mode: 'edit',
    expectedRevision: 1,
  });
  expect(
    (
      await f.service.save(
        edit,
        candidate(
          edit,
          {
            profileId: 'fake',
            fixedConfig: { model: 'model-two', credentialSlot: 'speech' },
            mutableConfig: { voice: 'other' },
          },
          { action: 'replace', value: 'rotated-secret' },
        ),
      )
    ).reply.type,
  ).toBe('saved');
  expect((await f.service.save(stale, candidate(stale, stale.init.payload.values))).reply.type).toBe('saveFailed');
  await f.service.cleanup();
  expect((await f.chats.getConfig(saved.voiceChatRef!))?.fixedConfig.model).toBe('model-one');
  const values = await Promise.all((await f.store.list()).map((account) => f.store.get(account)));
  expect(values).toContain('default-secret');
  expect(values).toContain('rotated-secret');
});

it('revokes closed and expired bindings, including a pending native write and a reopened UUID', async () => {
  const f = await setup();
  const dialog = await f.create();
  const hostBinding = f.service.binding(dialog);
  const nativeSet = f.store.set.bind(f.store);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.spyOn(f.store, 'set').mockImplementation(async (account, value) => {
    if (account.startsWith('voice-credential-')) {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    nativeSet(account, value);
  });
  const pending = f.service.save(dialog, candidate(dialog, undefined, { action: 'replace', value: 'late-secret' }));
  await started;
  await f.service.close(dialog);
  await expect(async () => await f.service.open(hostBinding)).rejects.toThrow();
  release();
  expect((await pending).reply.type).toBe('saveFailed');
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 0 });
  await f.service.discardDialogsBefore(Date.now() + 1);
  const reopened = await f.service.open(hostBinding);
  expect((await f.service.save(dialog, candidate(dialog))).reply.type).toBe('saveFailed');
  expect((await f.service.save(reopened, candidate(reopened))).reply.type).toBe('saved');
});

it('preserves the winning reference on competing edits and refuses another operation for one createId', async () => {
  const f = await setup();
  const first = await f.create();
  const created = await f.service.save(
    first,
    candidate(first, undefined, { action: 'replace', value: 'original-secret' }),
  );
  const originalOwner = (await f.repository.getChatOwner(created.voiceChatRef!.voiceChatId))!;
  const original = (await f.repository.getReferences(originalOwner)).speech;
  const duplicate = await f.service.open({ ...f.service.binding(first), dialogId: randomUUID() });
  expect(
    (await f.service.save(duplicate, candidate(duplicate, undefined, { action: 'replace', value: 'duplicate-secret' })))
      .reply.type,
  ).toBe('saveFailed');
  expect((await f.repository.getReferences(originalOwner)).speech).toBe(original);
  const editBinding = {
    ...f.common,
    scope: 'voiceChat',
    mode: 'edit',
    voiceChatRef: created.voiceChatRef!,
    expectedRevision: 0,
  };
  const left = await f.service.open({ ...editBinding, dialogId: randomUUID() });
  const right = await f.service.open({ ...editBinding, dialogId: randomUUID() });
  const results = await Promise.all([
    await f.service.save(left, candidate(left, left.init.payload.values, { action: 'replace', value: 'left-secret' })),
    await f.service.save(
      right,
      candidate(right, right.init.payload.values, { action: 'replace', value: 'right-secret' }),
    ),
  ]);
  expect(results.filter((result) => result.reply.type === 'saved')).toHaveLength(1);
  expect((await f.chats.getConfig(created.voiceChatRef!))?.configRevision).toBe(1);
  const active = (await f.repository.getReferences(originalOwner)).speech;
  await f.service.cleanup(true);
  expect(await f.store.get(active)).toBe(results[0].reply.type === 'saved' ? 'left-secret' : 'right-secret');
  expect(await f.store.get(original)).toBeUndefined();
});

it('recovers a partial staged write after restart without changing the old usable reference', async () => {
  const f = await setup();
  const first = await f.create();
  const created = await f.service.save(first, candidate(first, undefined, { action: 'replace', value: 'old-secret' }));
  const owner = (await f.repository.getChatOwner(created.voiceChatRef!.voiceChatId))!;
  const previous = (await f.repository.getReferences(owner)).speech;
  const edit = await f.service.open({
    ...f.common,
    scope: 'voiceChat',
    mode: 'edit',
    voiceChatRef: created.voiceChatRef!,
    expectedRevision: 0,
  });
  const request = candidate(edit, edit.init.payload.values, { action: 'replace', value: 'new-secret' });
  const nativeSet = f.store.set.bind(f.store);
  const set = vi.spyOn(f.store, 'set').mockImplementation((account, value) => {
    nativeSet(account, value);
    if (account.startsWith('voice-credential-')) throw new Error('failure after native write');
  });
  expect((await f.service.save(edit, request)).reply.type).toBe('saveFailed');
  expect((await f.repository.getReferences(owner)).speech).toBe(previous);
  expect(await f.store.get(previous)).toBe('old-secret');
  set.mockRestore();
  const reopened = await setup(f.dir, f.store);
  await reopened.service.cleanup(true);
  const restored = await reopened.service.open(f.service.binding(edit));
  expect((await reopened.service.save(restored, request)).reply.type).toBe('saved');
  expect(reopened.normalize).not.toHaveBeenCalled();
  expect(await f.store.get((await reopened.repository.getReferences(owner)).speech)).toBe('new-secret');
});

it('keeps a delayed superseded write tombstoned and deletes it on a later cleanup', async () => {
  const f = await setup();
  const dialog = await f.create();
  const request = candidate(dialog, undefined, { action: 'replace', value: 'delayed-secret' });
  const nativeSet = f.store.set.bind(f.store);
  let release!: () => void;
  let entered!: () => void;
  let delayedAccount = '';
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const set = vi.spyOn(f.store, 'set').mockImplementation(async (account, value) => {
    if (account.startsWith('voice-credential-') && !delayedAccount) {
      delayedAccount = account;
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    nativeSet(account, value);
  });
  const pending = f.service.save(dialog, request);
  await started;
  const reopened = await setup(f.dir, f.store);
  await reopened.service.cleanup(true);
  const restored = await reopened.service.open(f.service.binding(dialog));
  const winner = await reopened.service.save(restored, request);
  expect(winner.reply.type).toBe('saved');
  release();
  expect((await pending).reply.type).toBe('saveFailed');
  set.mockRestore();
  expect(await f.store.get(delayedAccount)).toBe('delayed-secret');
  await reopened.service.cleanup();
  expect(await f.store.get(delayedAccount)).toBeUndefined();
  const active = (
    await reopened.repository.getReferences((await reopened.repository.getChatOwner(winner.voiceChatRef!.voiceChatId))!)
  ).speech;
  expect(await f.store.get(active)).toBe('delayed-secret');
});

it('rolls back config and references together when completion fails, then replays a lost acknowledgement', async () => {
  const f = await setup();
  const create = await f.create();
  const created = await f.service.save(
    create,
    candidate(create, undefined, { action: 'replace', value: 'initial-key' }),
  );
  const owner = (await f.repository.getChatOwner(created.voiceChatRef!.voiceChatId))!;
  const previous = (await f.repository.getReferences(owner)).speech;
  const edit = await f.service.open({
    ...f.common,
    scope: 'voiceChat',
    mode: 'edit',
    voiceChatRef: created.voiceChatRef!,
    expectedRevision: 0,
  });
  const request = candidate(
    edit,
    { ...edit.init.payload.values, mutableConfig: { voice: 'changed-voice' } },
    { action: 'replace', value: 'updated-key' },
  );
  await f.database.db.exec(
    "CREATE TRIGGER stop_commit BEFORE UPDATE OF result_json ON voice_config_operations BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
  );
  expect((await f.service.save(edit, request)).reply.type).toBe('saveFailed');
  expect((await f.repository.getReferences(owner)).speech).toBe(previous);
  expect((await f.chats.getConfig(created.voiceChatRef!))?.configRevision).toBe(0);
  await f.database.db.exec('DROP TRIGGER stop_commit');
  const update = f.chats.updateConfig.bind(f.chats);
  const interrupted = vi.spyOn(f.chats, 'updateConfig').mockImplementationOnce(async (...args) => {
    await update(...args);
    throw new Error('lost acknowledgement after commit');
  });
  expect((await f.service.save(edit, request)).reply.type).toBe('saveFailed');
  interrupted.mockRestore();
  const restarted = await setup(f.dir, f.store);
  await restarted.service.cleanup(true);
  const replay = await restarted.service.save(await restarted.service.open(f.service.binding(edit)), request);
  expect(replay.reply.type).toBe('saved');
  expect((await restarted.chats.getConfig(created.voiceChatRef!))?.configRevision).toBe(1);
  expect((await restarted.chats.getConfig(created.voiceChatRef!))?.mutableConfig.voice).toBe('changed-voice');
  expect(await f.store.get((await restarted.repository.getReferences(owner)).speech)).toBe('updated-key');
  expect(restarted.normalize).not.toHaveBeenCalled();
});

it('rejects changed replacement values while the original request is still staged', async () => {
  const f = await setup();
  const dialog = await f.create();
  const message = candidate(dialog, undefined, { action: 'replace', value: 'first-value' });
  const nativeSet = f.store.set.bind(f.store);
  let release!: () => void;
  let entered!: () => void;
  const enteredStore = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.spyOn(f.store, 'set').mockImplementation(async (account, value) => {
    if (account.startsWith('voice-credential-')) {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    nativeSet(account, value);
  });
  const pending = f.service.save(dialog, message);
  await enteredStore;
  const conflict = await f.service.save(dialog, {
    ...message,
    payload: { ...message.payload, secretChanges: { speech: { action: 'replace', value: 'different-value' } } },
  });
  expect(conflict.reply.type === 'saveFailed' && conflict.reply.payload.code).toBe('ID_CONFLICT');
  release();
  expect((await pending).reply.type).toBe('saved');
});

it('rejects fixed mutation and plugin output that embeds a replacement credential', async () => {
  const f = await setup();
  const create = await f.create();
  const created = await f.service.save(create, candidate(create));
  const edit = await f.service.open({
    ...f.common,
    scope: 'voiceChat',
    mode: 'edit',
    voiceChatRef: created.voiceChatRef!,
    expectedRevision: 0,
  });
  const changed = { ...edit.init.payload.values, fixedConfig: { model: 'different', credentialSlot: 'speech' } };
  expect((await f.service.save(edit, candidate(edit, changed))).reply.type).toBe('saveFailed');
  expect(f.normalize).toHaveBeenCalledTimes(1);
  const other = await f.create();
  f.normalize.mockReturnValueOnce({
    profileId: 'fake',
    fixedConfig: { model: 'secret-in-config', credentialSlot: 'speech' },
    mutableConfig: { voice: 'voice' },
  });
  const result = await f.service.save(
    other,
    candidate(other, undefined, { action: 'replace', value: 'secret-in-config' }),
  );
  expect(result.reply.type).toBe('saveFailed');
  expect(JSON.stringify(result)).not.toContain('secret-in-config');
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 1 });
});

it('gives the authoritative validator prospective statuses for required and dependent options', async () => {
  const f = await setup();
  const dialog = await f.create();
  f.normalize.mockImplementationOnce((input, status) => {
    if (status.speech !== 'present') throw new Error('Required speech credential');
    return canonical.parse(input);
  });
  expect((await f.service.save(dialog, candidate(dialog))).reply.type).toBe('saveFailed');
  const canonicalValues = {
    profileId: 'fake',
    fixedConfig: { model: 'model-one', credentialSlot: 'speech' },
    mutableConfig: { voice: 'valid-dependent-voice' },
  };
  f.normalize.mockImplementationOnce((input, status) => {
    expect(status).toEqual({ speech: 'present' });
    const parsed = canonical.parse(input);
    if (parsed.fixedConfig.model === 'model-one' && parsed.mutableConfig.voice !== 'valid-dependent-voice')
      throw new Error('Unsupported dependent voice');
    return parsed;
  });
  expect(
    (await f.service.save(dialog, candidate(dialog, canonicalValues, { action: 'replace', value: 'provider-key' })))
      .reply.type,
  ).toBe('saved');
  expect(f.normalize).toHaveBeenCalledTimes(2);
});

it('keeps and clears credentials explicitly without reading values, and retains operation identity keys', async () => {
  const f = await setup();
  const dialog = await f.create();
  const created = await f.service.save(
    dialog,
    candidate(dialog, undefined, { action: 'replace', value: 'clearable-key' }),
  );
  const owner = (await f.repository.getChatOwner(created.voiceChatRef!.voiceChatId))!;
  const account = (await f.repository.getReferences(owner)).speech;
  const read = vi.spyOn(f.store, 'get');
  const keep = await f.service.open({
    ...f.common,
    scope: 'voiceChat',
    mode: 'edit',
    voiceChatRef: created.voiceChatRef!,
    expectedRevision: 0,
  });
  expect((await f.service.save(keep, candidate(keep, keep.init.payload.values))).reply.type).toBe('saved');
  expect((await f.repository.getReferences(owner)).speech).toBe(account);
  const clear = await f.service.open({
    ...f.common,
    dialogId: randomUUID(),
    scope: 'voiceChat',
    mode: 'edit',
    voiceChatRef: created.voiceChatRef!,
    expectedRevision: 1,
  });
  const cleared = await f.service.save(clear, candidate(clear, clear.init.payload.values, { action: 'clear' }));
  expect(cleared.reply.type === 'saved' && cleared.reply.payload.secretStatus.speech).toBe('missing');
  expect(read).not.toHaveBeenCalled();
  await f.service.cleanup();
  expect(await f.store.get(account)).toBeUndefined();
  const identity = (await f.database.db
    .prepare('SELECT identity_account FROM voice_config_operations WHERE identity_account IS NOT NULL')
    .get()) as { identity_account: string };
  expect(await f.store.get(identity.identity_account)).toMatch(/^[0-9a-f]{64}$/);
  expect(
    await f.database.db.prepare('SELECT count(*) AS n FROM voice_config_operations WHERE plan_json IS NOT NULL').get(),
  ).toEqual({ n: 0 });
});

it('cleans the losing identity account without deleting the winning concurrent request key', async () => {
  const f = await setup();
  const dialog = await f.create();
  const message = candidate(dialog, undefined, { action: 'replace', value: 'concurrent-key' });
  const nativeSet = f.store.set.bind(f.store);
  let release!: () => void;
  let entered!: () => void;
  let delayedAccount = '';
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.spyOn(f.store, 'set').mockImplementation(async (account, value) => {
    if (account.startsWith('voice-identity-') && !delayedAccount) {
      delayedAccount = account;
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    nativeSet(account, value);
  });
  const pending = f.service.save(dialog, message);
  await started;
  const winner = await f.service.save(dialog, message);
  expect(winner.reply.type).toBe('saved');
  release();
  expect(await pending).toEqual(winner);
  await f.service.cleanup();
  expect(await f.store.get(delayedAccount)).toBeUndefined();
  expect(await f.service.save(dialog, message)).toEqual(winner);
});

it('fences cancelled saves after identity access and retires abandoned operation keys', async () => {
  const f = await setup();
  const dialog = await f.create();
  const get = f.store.get.bind(f.store);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.spyOn(f.secrets.store, 'get').mockImplementation(async (account) => {
    entered();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return get(account);
  });
  const set = vi.spyOn(f.store, 'set');
  const request = candidate(dialog, undefined, { action: 'replace', value: 'cancelled-key' });
  const pending = f.service.save(dialog, request);
  await started;
  await f.service.close(dialog);
  release();
  expect((await pending).reply.type).toBe('saveFailed');
  expect(set.mock.calls.some(([account]) => account.startsWith('voice-credential-'))).toBe(false);
  await f.service.cleanup(true);
  expect(await f.store.list()).toEqual([]);
  expect(await f.repository.getOperation(request.messageId)).toBeUndefined();
});

it('refuses a changed installed slot list instead of silently dropping a saved reference', async () => {
  const f = await setup();
  const dialog = await f.create();
  const created = await f.service.save(
    dialog,
    candidate(dialog, undefined, { action: 'replace', value: 'retained-key' }),
  );
  const selected = f.registry.get('fake-plugin', 'fake', 1)!;
  const registry = new VoicePluginRegistry();
  registry.register(selected.manifest, [{ ...selected.profile, secretSlots: [] }]);
  const service = new PluginConfigService(registry, f.chats, f.repository, f.secrets);
  await expect(
    async () =>
      await service.open({
        ...f.common,
        scope: 'voiceChat',
        mode: 'edit',
        voiceChatRef: created.voiceChatRef!,
        expectedRevision: 0,
      }),
  ).rejects.toThrow();
  await expect(async () => await service.open(f.service.binding(dialog))).rejects.toThrow();
  expect(
    Object.keys(
      await f.repository.getReferences((await f.repository.getChatOwner(created.voiceChatRef!.voiceChatId))!),
    ),
  ).toEqual(['speech']);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function observeMethods(target: object) {
  return Object.entries(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(target)))
    .filter(([name, descriptor]) => name !== 'constructor' && typeof descriptor.value === 'function')
    .map(([name]) => vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, name));
}

it.each(['identity-set', 'identity-read', 'credential-set'] as const)(
  'quiesces a paused %s before database shutdown, for both native resolution and rejection',
  async (stage) => {
    for (const outcome of ['resolve', 'reject']) {
      const f = await setup();
      const create = await f.create();
      const created = await f.service.save(
        create,
        candidate(create, undefined, { action: 'replace', value: 'old-provider-value' }),
      );
      const owner = (await f.repository.getChatOwner(created.voiceChatRef!.voiceChatId))!;
      const active = (await f.repository.getReferences(owner)).speech;
      const dialog = await f.service.open({
        ...f.common,
        scope: 'voiceChat',
        mode: 'edit',
        voiceChatRef: created.voiceChatRef!,
        expectedRevision: 0,
      });
      const started = deferred<void>();
      const native = deferred<void>();
      const nativeSet = f.store.set.bind(f.store);
      const nativeGet = f.store.get.bind(f.store);
      const set = vi.spyOn(f.secrets.store, 'set').mockImplementation(async (account, value) => {
        if (
          (stage === 'identity-set' && account.startsWith('voice-identity-')) ||
          (stage === 'credential-set' && account.startsWith('voice-credential-'))
        ) {
          started.resolve();
          await native.promise;
        }
        nativeSet(account, value);
      });
      const get = vi.spyOn(f.secrets.store, 'get').mockImplementation(async (account) => {
        if (stage === 'identity-read') {
          started.resolve();
          await native.promise;
        }
        return nativeGet(account);
      });
      const pending = f.service.save(
        dialog,
        candidate(dialog, dialog.init.payload.values, { action: 'replace', value: 'late-provider-value' }),
      );
      await started.promise;
      await f.service.close(dialog);
      f.service.quiesce();
      const calls = [...observeMethods(f.repository), ...observeMethods(f.chats)];
      await f.database.onApplicationShutdown();
      if (outcome === 'resolve') native.resolve();
      else native.reject(new Error('native rejection'));
      expect((await pending).reply.type).toBe('saveFailed');
      await f.service.close(dialog);
      await expect(async () => await f.service.open(f.common)).rejects.toThrow();
      expect(() => f.service.binding(dialog)).toThrow();
      await expect(async () => await f.service.discardDialogsBefore(Date.now())).rejects.toThrow();
      await expect(async () => await f.service.recover()).rejects.toThrow();
      await expect(f.service.cleanupBatch()).rejects.toThrow();
      expect((await f.service.save(dialog, candidate(dialog))).reply.type).toBe('saveFailed');
      for (const call of calls) expect(call).not.toHaveBeenCalled();
      set.mockRestore();
      get.mockRestore();
      const restarted = await setup(f.dir, f.store);
      expect(await restarted.service.recover()).toBeUndefined();
      await restarted.service.cleanupBatch();
      expect((await restarted.repository.getReferences(owner)).speech).toBe(active);
      expect(await restarted.store.get(active)).toBe('old-provider-value');
      expect((await restarted.chats.getConfig(created.voiceChatRef!))?.configRevision).toBe(0);
    }
  },
);

async function orphanIdentities(f: Awaited<ReturnType<typeof setup>>, count: number) {
  const accounts: string[] = [];
  for (let i = 0; i < count; i++) {
    const account = await f.repository.reserveIdentity(randomUUID());
    await f.secrets.writeVoiceVersion(account, 'a'.repeat(64));
    await f.repository.retireIdentity(account);
    accounts.push(account);
  }
  return accounts.sort();
}

it('recovers synchronously without native deletion and fairly cleans beyond failed and stalled early accounts', async () => {
  const f = await setup();
  const accounts = await orphanIdentities(f, 13);
  const stalled = deferred<void>();
  const nativeDelete = f.store.delete.bind(f.store);
  const attempted: string[] = [];
  const remove = vi.spyOn(f.secrets.store, 'delete').mockImplementation(async (account) => {
    attempted.push(account);
    if (account === accounts[0]) {
      await stalled.promise;
      return nativeDelete(account);
    }
    if (account === accounts[1]) throw new Error('repeated native failure');
    return nativeDelete(account);
  });
  try {
    expect(await f.service.recover()).toBeUndefined();
    expect(remove).not.toHaveBeenCalled();
    for (let page = 0; page < 30; page++) {
      const result = await f.service.cleanupBatch({ limit: 3, waitMs: 100 });
      expect(result.attempted).toBeLessThanOrEqual(3);
      expect(result.inFlight).toBeLessThanOrEqual(4);
      if (
        new Set(attempted).size === accounts.length &&
        attempted.filter((account) => account === accounts[1]).length > 1
      ) {
        break;
      }
    }
    expect(new Set(attempted)).toEqual(new Set(accounts));
    expect(attempted.filter((account) => account === accounts[0])).toHaveLength(1);
    expect(attempted.filter((account) => account === accounts[1]).length).toBeGreaterThan(1);
    expect(
      await f.database.db
        .prepare("SELECT COUNT(*) AS n FROM voice_credential_versions WHERE state = 'tombstone'")
        .get(),
    ).toEqual({ n: accounts.length });
  } finally {
    f.service.quiesce();
    stalled.resolve();
    await waitForCallbacks();
  }
});

it('caps unresolved deletion calls at four, joins overlapping batches, and recovers capacity without duplicate admission', async () => {
  const f = await setup();
  await orphanIdentities(f, 10);
  const another = await setup();
  await orphanIdentities(another, 1);
  const releases = new Map<string, ReturnType<typeof deferred<void>>>();
  const nativeDelete = f.store.delete.bind(f.store);
  const remove = vi.spyOn(f.secrets.store, 'delete').mockImplementation(async (account) => {
    const gate = deferred<void>();
    releases.set(account, gate);
    await gate.promise;
    return nativeDelete(account);
  });
  try {
    const first = f.service.cleanupBatch({ limit: 8, waitMs: 100 });
    const overlapping = f.service.cleanupBatch({ limit: 8, waitMs: 100 });
    expect(await overlapping).toEqual(await first);
    for (let pass = 0; pass < 10 && remove.mock.calls.length < 4; pass++) {
      await f.service.cleanupBatch({ limit: 8, waitMs: 100 });
    }
    expect(remove).toHaveBeenCalledTimes(4);
    const saturated = await f.service.cleanupBatch({ limit: 8, waitMs: 100 });
    expect(saturated.saturated).toBe(true);
    expect(saturated.attempted).toBe(0);
    expect(remove).toHaveBeenCalledTimes(4);
    expect((await another.service.cleanupBatch({ waitMs: 100 })).attempted).toBe(0);
    another.service.quiesce();
    releases.get(remove.mock.calls[0][0])!.resolve();
    await waitForCallbacks();
    for (let pass = 0; pass < 10 && remove.mock.calls.length < 5; pass++) {
      await f.service.cleanupBatch({ limit: 8, waitMs: 100 });
    }
    expect(remove).toHaveBeenCalledTimes(5);
    expect(new Set(remove.mock.calls.map(([account]) => account)).size).toBe(5);
    f.service.quiesce();
    const calls = observeMethods(f.repository);
    await f.database.onApplicationShutdown();
    for (const gate of releases.values()) gate.reject(new Error('late deletion rejection'));
    await waitForCallbacks();
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  } finally {
    f.service.quiesce();
    another.service.quiesce();
    for (const gate of releases.values()) gate.resolve();
    await waitForCallbacks();
  }
});

it('stops an active cleanup immediately on quiesce and keeps late deletion callbacks away from a closed database', async () => {
  const f = await setup();
  await orphanIdentities(f, 6);
  const native = deferred<void>();
  const remove = vi.spyOn(f.secrets.store, 'delete').mockImplementation(async () => {
    await native.promise;
    return true;
  });
  const pending = f.service.cleanupBatch({ limit: 6, waitMs: 1000 });
  try {
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    const admitted = remove.mock.calls.length;
    expect(admitted).toBeGreaterThan(0);
    expect(admitted).toBeLessThanOrEqual(4);
    f.service.quiesce();
    const calls = observeMethods(f.repository);
    await f.database.onApplicationShutdown();
    const stopped = await pending;
    expect(stopped.stopped).toBe(true);
    native.resolve();
    await waitForCallbacks();
    expect(remove).toHaveBeenCalledTimes(admitted);
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  } finally {
    f.service.quiesce();
    native.resolve();
    await pending;
    await waitForCallbacks();
  }
});

it('bounds already admitted asynchronous deletions when native calls consume the deadline', async () => {
  const f = await setup();
  await orphanIdentities(f, 6);
  let now = 1000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const nativeDelete = f.store.delete.bind(f.store);
  const remove = vi.spyOn(f.secrets.store, 'delete').mockImplementation((account) => {
    now += 20;
    return nativeDelete(account);
  });
  try {
    const result = await f.service.cleanupBatch({ limit: 6, waitMs: 10 });
    expect(result.attempted).toBe(4);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(4));
    await waitForCallbacks();
    expect(remove).toHaveBeenCalledTimes(4);
    expect(result.hasMore).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it('pages abandoned operation retirement while preserving active credentials and retained receipt keys', async () => {
  const f = await setup();
  const create = await f.create();
  const saved = await f.service.save(
    create,
    candidate(create, undefined, { action: 'replace', value: 'retained-provider' }),
  );
  const before = (await f.store.list()).sort();
  const nativeSet = f.store.set.bind(f.store);
  const set = vi.spyOn(f.secrets.store, 'set').mockImplementation((account, value) => {
    if (account.startsWith('voice-credential-')) throw new Error('native failure');
    nativeSet(account, value);
  });
  for (let i = 0; i < 7; i++) {
    const dialog = await f.create();
    expect(
      (await f.service.save(dialog, candidate(dialog, undefined, { action: 'replace', value: 'abandoned-value' })))
        .reply.type,
    ).toBe('saveFailed');
    await f.service.close(dialog);
  }
  set.mockRestore();
  for (let i = 0; i < 20; i++) await f.service.cleanupBatch({ limit: 2 });
  expect(
    await f.database.db.prepare('SELECT COUNT(*) AS n FROM voice_config_operations WHERE result_json IS NULL').get(),
  ).toEqual({ n: 0 });
  expect((await f.store.list()).sort()).toEqual(before);
  expect((await f.chats.getConfig(saved.voiceChatRef!))?.configRevision).toBe(0);
});

it.each(['resolve', 'reject'])('fences terminal receipt identity-key replay on late native %s', async (outcome) => {
  const f = await setup();
  const dialog = await f.create();
  const request = candidate(dialog, undefined, { action: 'replace', value: 'committed-provider-value' });
  const saved = await f.service.save(dialog, request);
  const native = deferred<void>();
  const started = deferred<void>();
  const nativeGet = f.store.get.bind(f.store);
  const get = vi.spyOn(f.secrets.store, 'get').mockImplementation(async (account) => {
    started.resolve();
    await native.promise;
    return nativeGet(account);
  });
  const pending = f.service.save(dialog, request);
  await started.promise;
  await f.service.close(dialog);
  f.service.quiesce();
  const calls = [...observeMethods(f.repository), ...observeMethods(f.chats)];
  await f.database.onApplicationShutdown();
  if (outcome === 'resolve') native.resolve();
  else native.reject(new Error('native refusal'));
  expect((await pending).reply.type).toBe('saveFailed');
  for (const call of calls) expect(call).not.toHaveBeenCalled();
  get.mockRestore();
  const restarted = await setup(f.dir, f.store);
  await restarted.service.recover();
  await restarted.service.cleanupBatch();
  expect((await restarted.repository.getOperation(request.messageId))?.result).toEqual(saved);
  expect((await restarted.chats.getConfig(saved.voiceChatRef!))?.configRevision).toBe(0);
});
