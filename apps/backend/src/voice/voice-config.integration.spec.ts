import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Global, type INestApplication, Logger, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { MemorySecretStore } from '@pi-kit/secret-store';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  VOICE_CONTROL_MAX_BYTES,
  VoiceConfigCandidateSchema,
  VoiceConfigHandleSchema,
  VoiceConfigOpenedSchema,
  VoiceConfigSavedSchema,
  VoiceConfigSaveSchema,
  VoiceSettingsFrameMessageSchema,
  redactSecrets,
} from '@pi-kit/protocol';
import { PeerProxy } from '../peers/peer-proxy';
import { BearerTokenGuard } from '../app/auth.guard';
import { CONFIG } from '../app/config.token';
import { ContractModule, createContractDocument } from '../contract';
import { configureJsonBody } from '../app/http-body';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { PluginConfigRepository } from '../db/plugin-config.repository';
import { VoiceChatsRepository } from '../db/voice-chats.repository';
import { SecretsService } from '../secrets/secrets.service';
import { VoiceSettingsAssets } from '../voice-settings/voice-settings-assets';
import { PluginConfigService } from './plugin-config.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceConfigController } from './voice-config.controller';
import { VoiceConfigService } from './voice-config.service';
import { probeVoiceConfig } from './voice-config-native.test-helper';
// eslint-disable-next-line @nx/enforce-module-boundaries -- Exercise the installed GPT-Live profile.
import { liveProfileValidator } from '../../../../plugins/pipecat/live/config';
// eslint-disable-next-line @nx/enforce-module-boundaries -- Exercise both installed profiles at startup.
import { pipecatManifest, pipecatValidators } from '../../../../plugins/pipecat/registration';

const disposals: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
});

async function fixture(installPipecat = false) {
  const dir = mkdtempSync(join(tmpdir(), 'pk-config-integration-'));
  disposals.push(() => rmSync(dir, { recursive: true, force: true }));
  const database = await DatabaseService.create({ dataDir: dir });
  disposals.push(async () => await database.onApplicationShutdown());
  const instance = new InstanceRepository(database);
  const meta = new MetaRepository(database, instance);
  await meta.touchWorkspace(dir);
  const repository = new PluginConfigRepository(database);
  const store = new MemorySecretStore();
  const secrets = new SecretsService(store, { dataDir: dir }, meta);
  const chats = new VoiceChatsService(new VoiceChatsRepository(database), instance, meta);
  const registry = new VoicePluginRegistry();
  const assets = new VoiceSettingsAssets();
  const canonical = z.strictObject({
    profileId: z.literal('fake'),
    fixedConfig: z.strictObject({ model: z.enum(['one', 'two']) }),
    mutableConfig: z.strictObject({ voice: z.enum(['low', 'high']) }),
  });
  const normalize = vi.fn((input: unknown) => canonical.parse(input));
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
  assets.register({
    resourceId: 'fake-editor',
    style: '',
    script: `
    window.voiceSettingsEditor.onMessage(message=>{
      if(message.type==='init')document.getElementById('settings').innerHTML='<label>Model<select id="model" required><option value="">Choose</option><option>one</option><option>two</option></select></label><label>Voice<select id="voice" required><option value="">Choose</option><option>low</option><option>high</option></select></label><input id="secret" type="password">';
      if(message.type==='collect'){
        const secret=document.getElementById('secret');
        window.voiceSettingsEditor.send({type:'candidate',payload:{config:{profileId:'fake',fixedConfig:{model:document.getElementById('model').value},mutableConfig:{voice:document.getElementById('voice').value}},secretChanges:{speech:secret.value?{action:'replace',value:secret.value}:{action:'keep'}}}});
        secret.value='';
      }
      if(message.type==='saved')document.body.dataset.saved='true';
    });
  `,
  });
  if (installPipecat) {
    registry.register(pipecatManifest, pipecatValidators);
    assets.register({ resourceId: pipecatManifest.settingsResourceId, style: '', script: 'void 0;' });
  }
  const pluginConfig = new PluginConfigService(registry, chats, repository, secrets);
  const service = new VoiceConfigService(pluginConfig, chats, registry, assets, repository, instance, meta);
  @Global()
  @Module({ providers: [{ provide: CONFIG, useValue: { token: 'desktop-token', dev: false } }], exports: [CONFIG] })
  class ConfigFixture {}
  const module = await Test.createTestingModule({
    imports: [ConfigFixture, ContractModule],
    controllers: [VoiceConfigController],
    providers: [
      { provide: VoiceConfigService, useValue: service },
      { provide: APP_GUARD, useClass: BearerTokenGuard },
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication<NestExpressApplication>({ logger: false });
  configureJsonBody(app as NestExpressApplication);
  app.setGlobalPrefix('api');
  let frameDocument: { html: string; csp: string } | undefined;
  app
    .getHttpAdapter()
    .get('/api/voice-settings/fake-editor/frame.html', (_req: unknown, response: import('express').Response) => {
      if (!frameDocument) return response.sendStatus(404);
      response.setHeader('Content-Security-Policy', frameDocument.csp);
      response.setHeader('X-DNS-Prefetch-Control', 'off');
      return response.type('html').send(frameDocument.html);
    });
  const serveFrame = (document: { html: string; csp: string }) => {
    frameDocument = document;
  };
  await app.listen(0, '127.0.0.1');
  disposals.push(async () => await app.close());
  const url = await app.getUrl();
  const post = async (action: string, body: unknown, token = 'desktop-token') =>
    await fetch(`${url}/api/voice-config/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  const selection = {
    kind: 'create',
    projectRef: { instanceId: instance.instanceId, cwd: dir },
    title: 'Voice',
    pluginId: 'fake-plugin',
    profileId: 'fake',
    configSchemaVersion: 1,
    useDefaults: false,
    uiLanguage: 'en',
  };
  const candidate = {
    config: { profileId: 'fake', fixedConfig: { model: 'one' }, mutableConfig: { voice: 'low' } },
    secretChanges: { speech: { action: 'keep' } },
  };
  const open = async (input: unknown = selection) =>
    VoiceConfigOpenedSchema.parse(await (await post('open', input)).json());
  const save = async (handle: string, value: unknown = candidate, operationId = randomUUID()) =>
    VoiceConfigSavedSchema.parse(await (await post('save', { handle, operationId, candidate: value })).json());
  return {
    dir,
    url,
    app,
    registry,
    post,
    open,
    save,
    selection,
    candidate,
    service,
    pluginConfig,
    repository,
    instance,
    meta,
    chats,
    store,
    normalize,
    database,
    assets,
    serveFrame,
  };
}

it('creates, replays and reopens a durable canonical chat through authenticated HTTP', async () => {
  const f = await fixture();
  const reads = vi.spyOn(f.store, 'get');
  const opened = await f.post('open', f.selection);
  expect(opened.status).toBe(200);
  const dialog = await opened.json();
  expect(dialog.resourceId).toBe('fake-editor');
  expect(dialog.init.capabilities).toEqual(['secretChanges']);
  const request = { handle: dialog.handle, operationId: randomUUID(), candidate: f.candidate };
  const saved = await (await f.post('save', request)).json();
  expect(saved.result.type).toBe('saved');
  expect(await (await f.post('save', request)).json()).toEqual(saved);
  expect(f.normalize).toHaveBeenCalledTimes(1);
  expect((await f.chats.getConfig(saved.voiceChatRef))?.fixedConfig).toEqual({ model: 'one' });
  const edit = await (
    await f.post('open', { kind: 'edit', voiceChatRef: saved.voiceChatRef, uiLanguage: 'de' })
  ).json();
  expect(edit.init.values.fixedConfig).toEqual({ model: 'one' });
  expect(edit.init.uiLanguage).toBe('de');
  expect(reads).not.toHaveBeenCalled();
});

it('saves a documented voice on the existing GPT-Live thread', async () => {
  const f = await fixture();
  f.registry.register(
    {
      pluginId: 'pipecat',
      pluginVersion: '1',
      settingsResourceId: 'fake-editor',
      profiles: [
        {
          profileId: 'gpt-live',
          configSchemaVersion: 1,
          candidateSchemaId: 'PipecatLiveCandidate',
          canonicalSchemaId: 'PipecatLiveConfig',
        },
      ],
    },
    [liveProfileValidator],
  );
  const opened = await f.open({ ...f.selection, pluginId: 'pipecat', profileId: 'gpt-live' });
  const keep = { openai: { action: 'keep' } };
  const initial = await f.save(opened.handle, {
    config: { profileId: 'gpt-live' },
    secretChanges: { openai: { action: 'replace', value: 'thread-fixture-key' } },
  });
  const edit = { kind: 'edit', voiceChatRef: initial.voiceChatRef!, uiLanguage: 'de' };
  const dialog = await f.open(edit);
  const saveVoice = async (voice: string) =>
    await f.save(dialog.handle, {
      config: { ...dialog.init.values, mutableConfig: { language: 'de', voice } },
      secretChanges: keep,
    });
  expect((await saveVoice('marin')).result).toMatchObject({
    type: 'saveFailed',
    payload: { code: 'INVALID_ARGUMENT' },
  });
  const changed = await saveVoice('juni');
  expect(changed.voiceChatRef).toEqual(initial.voiceChatRef);
  expect((await f.chats.getConfig(edit.voiceChatRef))?.mutableConfig).toEqual({ language: 'de', voice: 'juni' });
  const reopened = await f.open(edit);
  expect(reopened.init.values.mutableConfig).toEqual({ language: 'de', voice: 'juni' });
  expect(
    (
      await f.save(reopened.handle, {
        config: reopened.init.values,
        secretChanges: { openai: { action: 'clear' } },
      })
    ).result.type,
  ).toBe('saved');
  const repair = await f.open(edit);
  expect(repair.init.secretStatus).toEqual({ openai: 'missing' });
  const repaired = await f.save(repair.handle, {
    config: repair.init.values,
    secretChanges: { openai: { action: 'replace', value: 'repair-fixture-key' } },
  });
  expect(repaired.voiceChatRef).toEqual(initial.voiceChatRef);
  expect((await f.open(edit)).init.secretStatus).toEqual({ openai: 'present' });
});

it('documents required response handles without disabling request-handle redaction', async () => {
  const f = await fixture();
  const document = createContractDocument(f.app);
  const schema = document.components!.schemas!['VoiceConfigOpened'] as {
    required: string[];
    properties: { handle: { type: string; writeOnly?: boolean } };
  };
  expect(schema.required).toContain('handle');
  expect(schema.properties.handle).toMatchObject({ type: 'string' });
  expect(schema.properties.handle.writeOnly).not.toBe(true);
  const handle = (await f.open()).handle;
  expect(redactSecrets(VoiceConfigHandleSchema, { handle })).toEqual({ handle: '[secret]' });
  const redacted = redactSecrets(VoiceConfigSaveSchema, { handle, operationId: randomUUID(), candidate: f.candidate });
  expect(JSON.stringify(redacted)).not.toContain(handle);
});

it('rejects wrapped C-P byte/depth overflow as HTTP400 before consuming operation retention', async () => {
  const f = await fixture();
  const handle = (await f.open()).handle;
  const frame = (payload: unknown) => ({
    v: 1,
    dialogId: randomUUID(),
    messageId: randomUUID(),
    type: 'candidate',
    payload,
  });
  const oversized = { ...f.candidate, secretChanges: { speech: { action: 'replace', value: '' } } };
  oversized.secretChanges.speech.value = 'x'.repeat(
    VOICE_CONTROL_MAX_BYTES - Buffer.byteLength(JSON.stringify(oversized)),
  );
  expect(Buffer.byteLength(JSON.stringify(oversized))).toBe(VOICE_CONTROL_MAX_BYTES);
  expect(VoiceConfigCandidateSchema.safeParse(oversized).success).toBe(true);
  expect(VoiceSettingsFrameMessageSchema.safeParse(frame(oversized)).success).toBe(false);
  const byteResponse = await f.post('save', { handle, operationId: randomUUID(), candidate: oversized });
  expect(byteResponse.status).toBe(400);
  expect(await byteResponse.json()).toMatchObject({ statusCode: 400 });
  let deep: unknown = {};
  let candidate: unknown;
  for (let depth = 0; depth < 80; depth++) {
    deep = { child: deep };
    const value = { ...f.candidate, config: { ...f.candidate.config, fixedConfig: { deep } } };
    if (
      VoiceConfigCandidateSchema.safeParse(value).success &&
      !VoiceSettingsFrameMessageSchema.safeParse(frame(value)).success
    ) {
      candidate = value;
      break;
    }
  }
  expect(candidate).toBeDefined();
  for (let index = 0; index < 128; index++) {
    expect((await f.post('save', { handle, operationId: randomUUID(), candidate })).status).toBe(400);
  }
  expect(f.normalize).not.toHaveBeenCalled();
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_config_operations').get()).toEqual({ n: 0 });
  expect((await f.save(handle)).result.type).toBe('saved');
});

it('keeps host and candidate identity separate and validates required plugin choices', async () => {
  const f = await fixture();
  const dialog = await f.open();
  for (const candidate of [
    { ...f.candidate, config: { profileId: 'fake' } },
    { ...f.candidate, config: { ...f.candidate.config, profileId: 'other' } },
    { ...f.candidate, secretChanges: { other: { action: 'clear' } } },
  ])
    expect((await f.save(dialog.handle, candidate)).result.type).toBe('saveFailed');
  for (const extra of [
    { dialogId: randomUUID() },
    { voiceChatRef: { instanceId: f.instance.instanceId, voiceChatId: randomUUID() } },
    { pluginId: 'other' },
  ]) {
    expect(
      (await f.post('save', { handle: dialog.handle, operationId: randomUUID(), candidate: f.candidate, ...extra }))
        .status,
    ).toBe(400);
  }
  expect(
    (await f.post('save', { handle: { ...dialog }, operationId: randomUUID(), candidate: f.candidate })).status,
  ).toBe(400);
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 0 });
});

it('preserves fixed configuration, commits mutable edits and reports concurrent revision conflicts', async () => {
  const f = await fixture();
  const created = await f.save((await f.open()).handle);
  const edit = { kind: 'edit', voiceChatRef: created.voiceChatRef, uiLanguage: 'en' };
  const first = await f.open(edit),
    second = await f.open(edit);
  expect(
    (await f.save(first.handle, { ...f.candidate, config: { profileId: 'fake', mutableConfig: { voice: 'high' } } }))
      .result,
  ).toMatchObject({ type: 'saveFailed', payload: { code: 'REVISION_CONFLICT' } });
  expect(
    (
      await f.save(first.handle, {
        ...f.candidate,
        config: { ...f.candidate.config, mutableConfig: { voice: 'high' } },
      })
    ).result.type,
  ).toBe('saved');
  expect((await f.save(second.handle)).result).toMatchObject({
    type: 'saveFailed',
    payload: { code: 'REVISION_CONFLICT' },
  });
  expect((await f.chats.getConfig(created.voiceChatRef!))?.mutableConfig).toEqual({ voice: 'high' });
  expect((await f.open(edit)).init.values.fixedConfig).toEqual({ model: 'one' });
});

it('pins selected defaults and retains credentials by reference without reading provider values', async () => {
  const f = await fixture();
  const defaults = {
    kind: 'defaults',
    instanceId: f.instance.instanceId,
    pluginId: 'fake-plugin',
    profileId: 'fake',
    configSchemaVersion: 1,
    uiLanguage: 'en',
  };
  const first = await f.open(defaults);
  expect(
    (
      await f.save(first.handle, {
        ...f.candidate,
        secretChanges: { speech: { action: 'replace', value: 'defaults-private-key' } },
      })
    ).result.type,
  ).toBe('saved');
  const read = vi.spyOn(f.store, 'get');
  const selected = await f.open({ ...f.selection, useDefaults: true });
  expect(selected.init.secretStatus).toEqual({ speech: 'present' });
  const chat = await f.save(selected.handle);
  expect(read).not.toHaveBeenCalled();
  const stale = await f.open({ ...f.selection, useDefaults: true });
  await f.save((await f.open(defaults)).handle, {
    ...f.candidate,
    config: { ...f.candidate.config, fixedConfig: { model: 'two' } },
  });
  expect((await f.save(stale.handle)).result.type).toBe('saveFailed');
  expect((await f.chats.getConfig(chat.voiceChatRef!))?.fixedConfig).toEqual({ model: 'one' });
  expect((await f.open({ kind: 'edit', voiceChatRef: chat.voiceChatRef, uiLanguage: 'en' })).init.secretStatus).toEqual(
    { speech: 'present' },
  );
});

it.each([
  { profileId: 'modular', germanVoice: 'alloy', fixed: { llm: { model: 'gpt-6-luna' } } },
  { profileId: 'gpt-live', germanVoice: 'nuri', fixed: { backendModel: 'gpt-6-luna' } },
  {
    profileId: 'openai-realtime',
    germanVoice: 'marin',
    fixed: { model: 'gpt-realtime-2.1' },
    initialOptions: {
      voice: 'marin',
      transcriptionModel: 'gpt-transcribe',
      maxOutputTokens: 'inf',
      noiseReduction: 'off',
      turnDetection: 'semantic_vad',
      semanticVadEagerness: 'auto',
      serverVadThreshold: 0.5,
      serverVadPrefixPaddingMs: 300,
      serverVadSilenceDurationMs: 500,
      serverVadIdleTimeoutMs: null,
    },
  },
])(
  'bootstraps $profileId and seeds new threads with scoped credentials and the app language',
  async ({ profileId, germanVoice, fixed, initialOptions }) => {
    const f = await fixture(true);
    const key = 'voice-plugin-defaults:pipecat:' + profileId + ':1';
    const profile = { pluginId: 'pipecat', profileId, configSchemaVersion: 1 };
    const selection = { ...f.selection, ...profile, uiLanguage: 'de' };
    const defaults = { kind: 'defaults', ...profile, instanceId: f.instance.instanceId, uiLanguage: 'en' };
    const bootstrap = await f.repository.getDefaults(key);
    expect(bootstrap).toMatchObject({ configRevision: 1, fixedConfig: fixed });
    expect(await f.repository.getReferences(key)).toEqual({});
    const beforeKey = await f.open(selection);
    expect(beforeKey.init.values.mutableConfig).toEqual({ ...initialOptions, language: 'de', voice: germanVoice });
    expect(beforeKey.init.secretStatus).toEqual({ openai: 'missing' });
    const keep = { openai: { action: 'keep' } };
    expect(
      (await f.save(beforeKey.handle, { config: beforeKey.init.values, secretChanges: keep })).result,
    ).toMatchObject({
      type: 'validationFailed',
      payload: { fieldErrors: [{ path: '/secretChanges/openai', code: 'REQUIRED_CREDENTIAL' }] },
    });
    expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 0 });

    const editor = await f.open(defaults);
    expect(editor.init.values.mutableConfig).toEqual(initialOptions ?? {});
    const saved = await f.save(editor.handle, {
      config: editor.init.values,
      secretChanges: { openai: { action: 'replace', value: 'profile-fixture-key' } },
    });
    expect(saved.result.type).toBe('saved');
    const refs = await f.repository.getReferences(key);
    expect(refs).toHaveProperty('openai');
    const inherited = await f.open(selection);
    expect(inherited.init.values.mutableConfig).toEqual({ ...initialOptions, language: 'de', voice: germanVoice });
    expect(inherited.init.secretStatus).toEqual({ openai: 'present' });
    expect(
      (
        await f.save(inherited.handle, {
          config: inherited.init.values,
          secretChanges: { openai: { action: 'clear' } },
        })
      ).result.type,
    ).toBe('validationFailed');
    expect(
      (
        await f.save(inherited.handle, {
          config: inherited.init.values,
          secretChanges: { openai: { action: 'replace', value: ' ' } },
        })
      ).result.type,
    ).toBe('validationFailed');
    const reads = vi.spyOn(f.store, 'get');
    const thread = await f.save(inherited.handle, { config: inherited.init.values, secretChanges: keep });
    expect(reads).not.toHaveBeenCalled();
    expect(thread.result.type).toBe('saved');
    const threadOwner = (await f.repository.getChatOwner(thread.voiceChatRef!.voiceChatId))!;
    expect(await f.repository.getReferences(threadOwner)).toEqual(refs);
    const different = await f.open(selection);
    const override = await f.save(different.handle, {
      config: different.init.values,
      secretChanges: { openai: { action: 'replace', value: 'another-thread-fixture-key' } },
    });
    expect(override.result.type).toBe('saved');
    const overrideOwner = (await f.repository.getChatOwner(override.voiceChatRef!.voiceChatId))!;
    expect(await f.repository.getReferences(overrideOwner)).not.toEqual(refs);
    expect(await f.repository.getReferences(key)).toEqual(refs);

    const fixedLanguage = await f.open({ ...defaults, uiLanguage: 'de' });
    expect(
      (
        await f.save(fixedLanguage.handle, {
          config: { ...fixedLanguage.init.values, mutableConfig: { language: 'en' } },
          secretChanges: keep,
        })
      ).result.type,
    ).toBe('saved');
    const customized = await f.repository.getDefaults(key);
    const restarted = new PluginConfigService(
      f.registry,
      f.chats,
      f.repository,
      new SecretsService(f.store, { dataDir: f.dir }, f.meta),
    );
    await restarted.initializeDefaults();
    expect(await f.repository.getDefaults(key)).toEqual(customized);
    expect(await f.repository.getReferences(key)).toEqual(refs);
    expect((await f.open(selection)).init.values.mutableConfig).toMatchObject({ language: 'en' });
    expect((await f.chats.getConfig(thread.voiceChatRef!))?.mutableConfig).toEqual({
      ...initialOptions,
      language: 'de',
      voice: germanVoice,
    });
  },
);

it('preserves an existing profile defaults snapshot from before the app-language option', async () => {
  const f = await fixture(true);
  const key = 'voice-plugin-defaults:pipecat:gpt-live:1';
  const bootstrap = (await f.repository.getDefaults(key))!;
  const oldDefaults = { ...bootstrap, configRevision: 4, mutableConfig: { language: 'de', voice: 'juni' } };
  await f.database.db.prepare('UPDATE settings SET value_json = ? WHERE key = ?').run(JSON.stringify(oldDefaults), key);
  await f.service.onApplicationBootstrap();
  const selection = { ...f.selection, pluginId: 'pipecat', profileId: 'gpt-live' };
  expect(await f.repository.getDefaults(key)).toEqual(oldDefaults);
  expect((await f.open(selection)).init.values.mutableConfig).toEqual(oldDefaults.mutableConfig);
});

it('continues bootstrapping after a plugin defaults callback fails and logs only the profile identity', async () => {
  const f = await fixture();
  const warning = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const broken = {
    ...pipecatValidators[0],
    builtInDefaults: () => {
      throw new Error('sensitive fixture error');
    },
  };
  f.registry.register(pipecatManifest, [broken, ...pipecatValidators.slice(1)]);
  await f.service.onApplicationBootstrap();
  expect(await f.repository.hasDefaults('voice-plugin-defaults:pipecat:modular:1')).toBe(false);
  expect(await f.repository.getDefaults('voice-plugin-defaults:pipecat:gpt-live:1')).toMatchObject({
    profileId: 'gpt-live',
    configRevision: 1,
  });
  expect(warning.mock.calls).toEqual([['Could not initialize defaults for voice profile pipecat/modular v1.']]);
});

it('leaves an unreadable existing defaults row untouched and initializes the other profile', async () => {
  const f = await fixture();
  f.registry.register(pipecatManifest, pipecatValidators);
  const key = 'voice-plugin-defaults:pipecat:modular:1';
  await f.database.db.prepare('INSERT INTO settings(key, value_json) VALUES (?, ?)').run(key, 'null');
  await f.service.onApplicationBootstrap();
  expect(await f.database.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key)).toEqual({
    value_json: 'null',
  });
  expect(await f.repository.getDefaults('voice-plugin-defaults:pipecat:gpt-live:1')).toMatchObject({
    profileId: 'gpt-live',
    configRevision: 1,
  });
});

it('does not echo denied replacement values in replies or logs and never falls back to plaintext', async () => {
  const f = await fixture();
  const lines: unknown[] = [];
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const)
    vi.spyOn(Logger.prototype, level).mockImplementation((message) => {
      lines.push(message);
    });
  vi.spyOn(f.store, 'set').mockImplementation(() => {
    throw new Error('native denied private-value');
  });
  const result = await f.save((await f.open()).handle, {
    ...f.candidate,
    secretChanges: { speech: { action: 'replace', value: 'private-value' } },
  });
  expect(result.result).toMatchObject({ type: 'saveFailed', payload: { code: 'STORAGE_FAILED' } });
  expect(JSON.stringify([result, lines])).not.toContain('private-value');
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 0 });
});

it('durably closes a delayed save and rejects stale callbacks and restoration', async () => {
  const f = await fixture();
  const dialog = await f.open();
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
  const pending = f.save(dialog.handle, {
    ...f.candidate,
    secretChanges: { speech: { action: 'replace', value: 'delayed-key' } },
  });
  await started;
  expect((await f.post('close', { handle: dialog.handle })).status).toBe(200);
  release();
  expect((await pending).result.type).toBe('saveFailed');
  expect((await f.post('restore', { handle: dialog.handle })).status).toBe(404);
  expect(
    (await f.post('save', { handle: dialog.handle, operationId: randomUUID(), candidate: f.candidate })).status,
  ).toBe(404);
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 0 });
});

it('restores an uncertain committed result and refuses changed operation payloads', async () => {
  const f = await fixture();
  const dialog = await f.open();
  const operationId = randomUUID();
  const saved = await f.save(dialog.handle, f.candidate, operationId);
  const restored = VoiceConfigOpenedSchema.parse(await (await f.post('restore', { handle: dialog.handle })).json());
  expect(restored.completed).toEqual(saved);
  const changed = { ...f.candidate, config: { ...f.candidate.config, mutableConfig: { voice: 'high' } } };
  expect((await f.save(dialog.handle, changed, operationId)).result).toMatchObject({
    type: 'saveFailed',
    payload: { code: 'ID_CONFLICT' },
  });
  expect(await f.database.db.prepare('SELECT count(*) AS n FROM voice_chats').get()).toEqual({ n: 1 });
});

it('reauthorizes forgotten projects and fails closed on malformed canonical plugin output', async () => {
  const f = await fixture();
  const dialog = await f.open();
  f.normalize.mockReturnValueOnce({ ...f.candidate.config, extra: 'unregistered' } as never);
  expect((await f.save(dialog.handle)).result.type).toBe('saveFailed');
  await f.meta.forgetWorkspace(f.dir);
  expect((await f.post('restore', { handle: dialog.handle })).status).toBe(404);
  expect(
    (await f.post('save', { handle: dialog.handle, operationId: randomUUID(), candidate: f.candidate })).status,
  ).toBe(404);
});

it('excludes configuration routes from actual incoming, outgoing and local instance forwarding', async () => {
  const f = await fixture();
  const proxy = new PeerProxy({} as never, {} as never, {} as never);
  for (const action of ['open', 'restore', 'save', 'close']) {
    const path = `/api/voice-config/${action}`;
    await expect(proxy.self(path, { method: 'POST' } as never, {} as never)).rejects.toThrow('unavailable');
    await expect(proxy.incoming('paired-peer-token', path, { method: 'POST' } as never, {} as never)).rejects.toThrow(
      'unavailable',
    );
    await expect(proxy.remote(randomUUID(), undefined, path, { method: 'POST' } as never, {} as never)).rejects.toThrow(
      'unavailable',
    );
  }
  expect(f.normalize).not.toHaveBeenCalled();
});

it('expires process-local handles after restart while committed chats remain readable', async () => {
  const f = await fixture();
  const opened = await f.open();
  const saved = await f.save(opened.handle);
  await f.service.onModuleDestroy();
  const registry = new VoicePluginRegistry();
  const assets = new VoiceSettingsAssets();
  // A fresh integration owner cannot restore a previous process map, even with its valid former opaque handle.
  const freshConfig = new PluginConfigService(
    registry,
    f.chats,
    f.repository,
    new SecretsService(f.store, { dataDir: f.dir }, f.meta),
  );
  const fresh = new VoiceConfigService(freshConfig, f.chats, registry, assets, f.repository, f.instance, f.meta);
  await fresh.onModuleInit();
  disposals.push(async () => await fresh.onModuleDestroy());
  await expect(async () => await fresh.restore({ handle: opened.handle })).rejects.toThrow('Not Found');
  expect((await f.chats.getConfig(saved.voiceChatRef!))?.fixedConfig).toEqual({ model: 'one' });
});

it('bounds editor retention and expires abandoned authority before permitting another editor', async () => {
  const f = await fixture();
  const first = await f.open();
  for (let index = 1; index < 64; index++) await f.open();
  expect((await f.post('open', f.selection)).status).toBe(503);
  vi.spyOn(Date, 'now').mockReturnValue(first.expiresAt + 1000);
  expect((await f.post('restore', { handle: first.handle })).status).toBe(404);
  expect((await f.post('open', f.selection)).status).toBe(200);
});

it('fences native save continuations before database shutdown without awaiting native consent forever', async () => {
  const f = await fixture();
  const opened = await f.open();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const nativeSet = f.store.set.bind(f.store);
  vi.spyOn(f.store, 'set').mockImplementation(async (account, value) => {
    if (account.startsWith('voice-credential-')) {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    nativeSet(account, value);
  });
  const pending = f.save(opened.handle, {
    ...f.candidate,
    secretChanges: { speech: { action: 'replace', value: 'late-native-value' } },
  });
  await started;
  await f.service.onModuleDestroy();
  await f.database.onApplicationShutdown();
  const ready = vi.spyOn(f.repository, 'readyCredential');
  const abandoned = vi.spyOn(f.repository, 'abandon');
  release();
  expect((await pending).result.type).toBe('saveFailed');
  expect(ready).not.toHaveBeenCalled();
  expect(abandoned).not.toHaveBeenCalled();
});

it.skipIf(process.env['PI_KIT_ELECTRON_PROBE'] !== '1')(
  'saves through the real isolated editor, bound source, generated client and authenticated HTTP',
  async () => {
    const f = await fixture();
    const outcome = await probeVoiceConfig({
      app: f.app,
      url: f.url,
      directory: f.dir,
      opened: await f.open(),
      asset: f.assets.get('fake-editor')!,
      serveFrame: f.serveFrame,
    });
    expect(outcome).toMatchObject({
      required: true,
      cleared: true,
      saved: {
        result: {
          type: 'saved',
          payload: { canonicalValues: { fixedConfig: { model: 'one' }, mutableConfig: { voice: 'high' } } },
        },
      },
    });
    expect(JSON.stringify(outcome)).not.toContain('native-private-value');
    const result = VoiceConfigSavedSchema.parse((outcome as { saved: unknown }).saved);
    expect((await f.chats.getConfig(result.voiceChatRef!))?.mutableConfig).toEqual({ voice: 'high' });
  },
  40_000,
);

it('rejects unauthorized, unknown project and forged handle requests before normalization', async () => {
  const f = await fixture();
  expect((await f.post('open', f.selection, 'device-token')).status).toBe(401);
  expect(
    (await f.post('open', { ...f.selection, projectRef: { ...f.selection.projectRef, instanceId: randomUUID() } }))
      .status,
  ).toBe(404);
  expect(
    (await f.post('open', { ...f.selection, projectRef: { ...f.selection.projectRef, cwd: tmpdir() } })).status,
  ).toBe(404);
  expect(
    (await f.post('save', { handle: 'a'.repeat(64), operationId: randomUUID(), candidate: f.candidate })).status,
  ).toBe(404);
  expect(f.normalize).not.toHaveBeenCalled();
});
