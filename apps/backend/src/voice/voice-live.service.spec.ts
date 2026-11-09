import 'reflect-metadata';
import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { z } from 'zod';
import { MemorySecretStore } from '@pi-kit/secret-store';
import { voiceLiveStart, voiceLiveSurface } from '@pi-kit/api/generated';
import { VoiceStartSessionReplySchema, VoiceSurfaceOpenedSchema } from '@pi-kit/protocol';
import type { SessionRef, VoiceSessionBootstrap } from '@pi-kit/protocol';
import { historyApiFixture } from '../threads/history-api.fixture';
import { VoiceSessionRepository } from '../db/voice-session.repository';
import { VoiceInputRepository } from '../db/voice-input.repository';
import { VoiceStateRepository } from '../db/voice-state.repository';
import { VoiceConversationReceiptRepository } from '../db/voice-conversation-receipt.repository';
import { PluginConfigRepository } from '../db/plugin-config.repository';
import { DatabaseService } from '../db/database.service';
import { SecretsService } from '../secrets/secrets.service';
import { CONFIG } from '../app/config.token';
import { BearerTokenGuard } from '../app/auth.guard';
import { ContractModule, createContractDocument } from '../contract';
import { VoiceLiveService } from './voice-live.service';
import { VoiceLiveController } from './voice-live.controller';
import { VoiceSurfaceService } from './voice-surface.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceLivePluginRegistry, type VoiceLiveHost, type VoiceLiveAdapter } from './voice-live-plugin.service';
import { ConversationRecordsService } from './conversation-records.service';
import type { VoiceChatsService } from './voice-chats.service';
import { VoiceHistoryRepository } from '../db/voice-history.repository';
import { VoiceSessionWriteGuard } from '../db/voice-session-write-guard';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture(
  beforeStartup?: (ports: {
    chats: VoiceChatsService;
    sessions: VoiceSessionRepository;
    inputs: VoiceInputRepository;
    history: VoiceHistoryRepository;
    instanceId: string;
    directory: string;
  }) => void,
) {
  const f = await historyApiFixture('live', undefined, true);
  cleanup.push(() => f.close());
  f.projects.setSetting('voice:endingSeconds', 1);
  const inputs = new VoiceInputRepository(f.database, f.voiceGuard, f.voiceRecords);
  const states = new VoiceStateRepository(f.database, f.voiceGuard, f.voiceRecords);
  const receipts = new VoiceConversationReceiptRepository(f.database, f.voiceGuard, f.voiceRecords);
  const sessions = new VoiceSessionRepository(f.database, f.voiceGuard, receipts);
  const records = new ConversationRecordsService(f.voiceRecords, inputs, states, receipts);
  beforeStartup?.({
    chats: f.voiceChats,
    sessions,
    inputs,
    history: f.voiceRecords,
    instanceId: f.instances.instanceId,
    directory: f.directory,
  });
  const configuration = new VoicePluginRegistry();
  configuration.register(
    {
      pluginId: 'dummy',
      pluginVersion: '1',
      settingsResourceId: 'dummy-editor',
      profiles: [
        {
          profileId: 'dummy',
          configSchemaVersion: 1,
          candidateSchemaId: 'DummyCandidate',
          canonicalSchemaId: 'DummyCanonical',
        },
      ],
    },
    [
      {
        profileId: 'dummy',
        configSchemaVersion: 1,
        secretSlots: ['speech'],
        normalize: (value) => value,
        canonicalSchema: z.strictObject({
          profileId: z.literal('dummy'),
          fixedConfig: z.strictObject({}),
          mutableConfig: z.strictObject({}),
        }),
      },
    ],
  );
  const plugins = new VoiceLivePluginRegistry(configuration);
  const adapters = new Map<
    string,
    {
      host: VoiceLiveHost;
      bootstrap: VoiceSessionBootstrap;
      adapter: VoiceLiveAdapter;
      revoked: ReturnType<typeof vi.fn>;
      seen: unknown[];
      seq: number;
    }
  >();
  const mode = {
    ready: true,
    loseReply: false,
    beforeInput: async (): Promise<void> => undefined,
    beforeFlush: async (): Promise<void> => undefined,
    afterStart: async (): Promise<void> => undefined,
    beforeReady: (_bootstrap: VoiceSessionBootstrap): void => undefined,
  };
  plugins.register({
    pluginId: 'dummy',
    profileId: 'dummy',
    configSchemaVersion: 1,
    stateFormats: [1],
    create(host) {
      const runtime = {
        host,
        bootstrap: undefined as unknown as VoiceSessionBootstrap,
        adapter: undefined as unknown as VoiceLiveAdapter,
        revoked: vi.fn(),
        seen: [] as unknown[],
        seq: 0,
      };
      const adapter: VoiceLiveAdapter = {
        async start(bootstrap) {
          runtime.bootstrap = bootstrap;
          adapters.set(bootstrap.session.sessionId, runtime);
          host.onRevoke(runtime.revoked);
          let page = bootstrap.historySnapshot;
          while (page.nextCursor) {
            const reply = await host.history({
              v: 1,
              callId: randomUUID(),
              op: 'getChatHistory',
              params: {
                chatRef: { type: 'voice', ...bootstrap.session.voiceChatRef },
                selection: { kind: 'all' },
                cursor: page.nextCursor,
              },
            });
            if (!reply.ok) throw new Error('Dummy reconstruction failed.');
            page = reply.result;
          }
          mode.beforeReady(bootstrap);
          if (mode.ready)
            host.event({
              v: 1,
              eventId: randomUUID(),
              session: bootstrap.session,
              seq: ++runtime.seq,
              type: 'pluginReady',
              payload: { throughHistorySeq: bootstrap.historyHeadSeq },
            });
          await mode.afterStart();
        },
        async input(input) {
          runtime.seen.push(input);
          expect(
            inputs.forResume(runtime.bootstrap.session.voiceChatRef).find((row) => row.inputId === input.inputId)
              ?.inputStatus,
          ).toBe('unknown');
          await mode.beforeInput();
          if (mode.loseReply) throw new Error('Adapter reply was lost.');
          return {
            v: 1,
            eventId: randomUUID(),
            session: runtime.bootstrap.session,
            seq: ++runtime.seq,
            type: 'inputApplied',
            payload: { inputId: input.inputId, messageId: input.messageId },
          };
        },
        async flush(request) {
          await mode.beforeFlush();
          return {
            checkpoint: {
              writeId: request.writeId,
              expectedRevision: request.expectedRevision,
              formatVersion: 1,
              throughHistorySeq: request.throughHistorySeq,
              state: { included: runtime.seen.map((item) => (item as { inputId: string }).inputId) },
            },
            finish: {
              endId: request.endId,
              finalStateRevision: request.expectedRevision + 1,
              throughHistorySeq: request.throughHistorySeq,
              lastEventSeq: runtime.seq,
            },
          };
        },
        close: vi.fn(),
        onHostEvent: vi.fn(),
      };
      runtime.adapter = adapter;
      return adapter;
    },
  });
  const store = new MemorySecretStore();
  const secrets = new SecretsService(store, { dataDir: f.directory }, f.database, f.projects);
  const references = new PluginConfigRepository(f.database);
  const surfaces = new VoiceSurfaceService();
  const live = new VoiceLiveService(
    sessions,
    records,
    states,
    f.voiceRecords,
    inputs,
    receipts,
    f.voiceChats,
    f.projects,
    plugins,
    configuration,
    references,
    secrets,
    surfaces,
    f.voiceReader,
  );
  @Global()
  @Module({ providers: [{ provide: CONFIG, useValue: f.config }], exports: [CONFIG] })
  class Configuration {}
  Reflect.defineMetadata('design:paramtypes', [VoiceLiveService, VoiceSurfaceService], VoiceLiveController);
  const module = await Test.createTestingModule({
    imports: [Configuration, ContractModule],
    controllers: [VoiceLiveController],
    providers: [
      { provide: VoiceLiveService, useValue: live },
      { provide: VoiceSurfaceService, useValue: surfaces },
      { provide: DatabaseService, useValue: f.database },
    ],
  }).compile();
  const app = module.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalGuards(new BearerTokenGuard(new Reflector(), f.config));
  await app.listen(0, '127.0.0.1');
  cleanup.push(() => app.close());
  const url = await app.getUrl();
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + '/api/voice-live/' + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.config.token}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const surface = async () => (await (await post('surface', {})).json()) as { handle: string; surfaceId: string };
  const chat = () => {
    const result = f.voiceChats.create({
      createId: randomUUID(),
      projectRef: { instanceId: f.instances.instanceId, cwd: f.directory },
      title: 'Voice',
      config: {
        pluginId: 'dummy',
        profileId: 'dummy',
        configSchemaVersion: 1,
        fixedConfig: {},
        mutableConfig: {},
        provenance: { pluginVersion: '1' },
      },
    });
    if (result.kind === 'idConflict') throw new Error('Unexpected fixture conflict');
    return result.chat.voiceChatRef;
  };
  const start = async (
    s: Awaited<ReturnType<typeof surface>>,
    ref = chat(),
    startId = randomUUID(),
    takeover?: { token: string },
  ) =>
    (
      await post('start', {
        handle: s.handle,
        call: {
          v: 1,
          callId: randomUUID(),
          op: 'startSession',
          params: { voiceChatRef: ref, startId, surfaceId: s.surfaceId, ...(takeover ? { takeover } : {}) },
        },
      })
    ).json();
  const connected = async (session: SessionRef) => {
    await vi.waitFor(() => expect(sessions.status(session.voiceChatRef)?.state).toBe('connected'), { timeout: 5000 });
    return adapters.get(session.sessionId)!;
  };
  const end = async (s: Awaited<ReturnType<typeof surface>>, session: SessionRef) =>
    (
      await post('end', {
        handle: s.handle,
        session,
        call: { v: 1, callId: randomUUID(), op: 'endSession', params: { endId: randomUUID(), reason: 'hangup' } },
      })
    ).json();
  return {
    ...f,
    app,
    live,
    surfaces,
    sessions,
    states,
    inputs,
    receipts,
    adapters,
    mode,
    store,
    secrets,
    references,
    post,
    surface,
    chat,
    start,
    connected,
    end,
  };
}

it('authenticates issued surfaces and keeps response handles and challenge tokens', async () => {
  const f = await fixture();
  expect((await f.post('surface', {}, { authorization: 'Bearer wrong' })).status).toBe(401);
  expect((await f.post('surface', {}, { 'x-pi-device-id': 'forged' })).status).toBe(401);
  expect((await f.post('surface', { surfaceId: 'forged' })).status).toBe(400);
  const a = await f.surface();
  const b = await f.surface();
  const first = await f.start(a);
  await f.connected(first.result.status.session);
  const conflict = await f.start(b, first.result.status.session.voiceChatRef);
  expect(conflict).toMatchObject({
    ok: false,
    error: { code: 'SESSION_CONFLICT', context: { takeover: { token: expect.any(String) } } },
  });
  const document = createContractDocument(f.app);
  const schemas = document.components!.schemas as Record<
    string,
    { required?: string[]; properties?: Record<string, unknown> }
  >;
  expect(schemas['VoiceSurfaceOpened'].required).toContain('handle');
  expect(schemas['VoiceSurfaceOpened'].properties?.['handle']).not.toHaveProperty('writeOnly');
  expect(schemas['VoiceTakeoverChallengeToken']).not.toHaveProperty('writeOnly');
  expect(schemas['VoiceTakeoverChallengeToken']).toMatchObject({ $ref: '#/components/schemas/VoiceCursor' });
});

it('preserves required handles and takeover tokens through the actual generated client', async () => {
  const f = await fixture();
  const connection = { baseUrl: await f.app.getUrl(), auth: f.config.token };
  const surface = await voiceLiveSurface({ ...connection, body: {} });
  if (!surface.data) throw new Error('Expected an issued surface.');
  const handle: string = surface.data.handle;
  expect(VoiceSurfaceOpenedSchema.parse(surface.data).handle).toBe(handle);
  const ref = f.chat();
  const first = await voiceLiveStart({
    ...connection,
    body: {
      handle,
      call: {
        v: 1,
        callId: randomUUID(),
        op: 'startSession',
        params: { voiceChatRef: ref, startId: randomUUID(), surfaceId: surface.data.surfaceId },
      },
    },
  });
  const started = VoiceStartSessionReplySchema.parse(first.data);
  if (!started.ok) throw new Error(started.error.message);
  await f.connected(started.result.status.session);
  const other = await voiceLiveSurface({ ...connection, body: {} });
  if (!other.data) throw new Error('Expected a second issued surface.');
  const conflict = await voiceLiveStart({
    ...connection,
    body: {
      handle: other.data.handle,
      call: {
        v: 1,
        callId: randomUUID(),
        op: 'startSession',
        params: { voiceChatRef: ref, startId: randomUUID(), surfaceId: other.data.surfaceId },
      },
    },
  });
  const reply = conflict.data;
  if (!reply || reply.ok || reply.error.code !== 'SESSION_CONFLICT' || !reply.error.context.takeover)
    throw new Error('Expected the generated client to preserve the takeover challenge.');
  const token: string = reply.error.context.takeover.token;
  expect(token.length).toBeGreaterThan(0);
  expect(VoiceStartSessionReplySchema.parse(reply)).toMatchObject({
    error: { context: { takeover: { token } } },
  });
  for (const [path, operations] of Object.entries(createContractDocument(f.app).paths)) {
    if (path.startsWith('/api/voice-live/')) expect(operations?.post).not.toHaveProperty('x-remote', true);
  }
});

it('reconstructs confirmed own state/history and claims exact typed input once before adapter invocation', async () => {
  const f = await fixture();
  const s = await f.surface();
  const started = await f.start(s);
  const session = started.result.status.session;
  const adapter = await f.connected(session);
  const inputId = randomUUID();
  const text = '  exact\ninput  ';
  const send = () =>
    f
      .post('text', {
        handle: s.handle,
        session,
        call: { v: 1, callId: randomUUID(), op: 'submitText', params: { inputId, text } },
      })
      .then((r) => r.json());
  f.mode.loseReply = true;
  expect(await send()).toMatchObject({ ok: true, result: { inputId, inputStatus: 'unknown' } });
  expect(await send()).toMatchObject({ ok: true, result: { inputStatus: 'unknown' } });
  expect(adapter.seen).toHaveLength(1);
  expect(adapter.seen[0]).toMatchObject({ inputId, text });
  expect(f.voiceRecords.read(session.voiceChatRef).entries).toHaveLength(1);
  await f.end(s, session);
  await vi.waitFor(() => expect(f.sessions.status(session.voiceChatRef)?.state).toBe('ended'));
  expect(adapter.revoked).toHaveBeenCalledOnce();
  expect(adapter.adapter.onHostEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'sessionEnding' }));
  const resumed = await f.start(s, session.voiceChatRef);
  const next = await f.connected(resumed.result.status.session);
  expect(next.bootstrap.state?.revision).toBe(1);
  expect(next.bootstrap.historySnapshot.items[0].text).toBe(text);
  expect(next.host.inputs()[0]).toMatchObject({ inputId, inputStatus: 'unknown', text });
  expect(next.seen).toHaveLength(0);
});

it('allows two surfaces, keeps history viewing inert and transfers same-chat ownership through the actual challenge', async () => {
  const f = await fixture();
  const a = await f.surface();
  const b = await f.surface();
  const first = await f.start(a);
  const session = first.result.status.session;
  const old = await f.connected(session);
  const other = await f.start(b);
  await f.connected(other.result.status.session);
  await f.post('status', { handle: b.handle, voiceChatRef: session.voiceChatRef });
  expect(f.sessions.status(session.voiceChatRef)?.state).toBe('connected');
  expect(old.revoked).not.toHaveBeenCalled();
  const unconfirmed = await f.start(b, session.voiceChatRef);
  expect(unconfirmed).toMatchObject({ ok: false, error: { code: 'SESSION_CONFLICT' } });
  expect(f.sessions.status(other.result.status.session.voiceChatRef)?.state).toBe('connected');
  const admittedWrite = randomUUID();
  const complete = old.host.beginCheckpoint(admittedWrite);
  const c = await f.surface();
  const startId = randomUUID();
  const challenge = await f.start(c, session.voiceChatRef, startId);
  const reserved = await f.start(c, session.voiceChatRef, startId, { token: challenge.error.context.takeover.token });
  expect(reserved.result.kind).toBe('reserved');
  expect(old.revoked).toHaveBeenCalledOnce();
  expect(f.sessions.status(session.voiceChatRef)?.session.generation).toBe(session.generation);
  expect(
    complete({ writeId: admittedWrite, expectedRevision: 0, formatVersion: 1, throughHistorySeq: 0, state: {} })
      .revision,
  ).toBe(1);
  await vi.waitFor(() =>
    expect(f.sessions.status(session.voiceChatRef)?.session.generation).toBe(session.generation + 1),
  );
  await f.connected(f.sessions.status(session.voiceChatRef)!.session);
  expect(() => old.host.inputs()).toThrow();
  expect(() =>
    complete({ writeId: admittedWrite, expectedRevision: 0, formatVersion: 1, throughHistorySeq: 0, state: {} }),
  ).toThrow();
  expect(f.sessions.status(other.result.status.session.voiceChatRef)?.state).toBe('connected');
});

it('joins an admitted checkpoint during ending and fences paused input before actual database shutdown', async () => {
  const f = await fixture();
  const s = await f.surface();
  const started = await f.start(s);
  const session = started.result.status.session;
  const adapter = await f.connected(session);
  const writeId = randomUUID();
  const complete = adapter.host.beginCheckpoint(writeId);
  await f.end(s, session);
  expect(complete({ writeId, expectedRevision: 0, formatVersion: 1, throughHistorySeq: 0, state: {} }).revision).toBe(
    1,
  );
  await vi.waitFor(() => expect(f.sessions.snapshot(session).finish?.outcome).toBe('saved'));
  const next = await f.start(s, session.voiceChatRef);
  const active = next.result.status.session;
  const nextAdapter = await f.connected(active);
  let release!: () => void;
  f.mode.beforeInput = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const sending = f.post('text', {
    handle: s.handle,
    session: active,
    call: { v: 1, callId: randomUUID(), op: 'submitText', params: { inputId: randomUUID(), text: 'paused' } },
  });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  await f.app.close();
  expect(f.database.db.open).toBe(false);
  const applied = vi.spyOn(f.inputs, 'applied');
  release();
  await sending;
  expect(applied).not.toHaveBeenCalled();
  expect(nextAdapter.revoked).toHaveBeenCalledOnce();
});

it('rejects unavailable B before changing A and rejects cross-chat plugin events and stale surface IDs', async () => {
  const f = await fixture();
  const s = await f.surface();
  const first = await f.start(s);
  const session = first.result.status.session;
  const adapter = await f.connected(session);
  const missing = f.chat();
  f.database.db.prepare('UPDATE voice_chats SET plugin_id = ? WHERE id = ?').run('not-installed', missing.voiceChatId);
  expect(await f.start(s, missing)).toMatchObject({ ok: false, error: { code: 'PLUGIN_UNAVAILABLE' } });
  expect(f.sessions.status(session.voiceChatRef)?.state).toBe('connected');
  expect(adapter.revoked).not.toHaveBeenCalled();
  expect(await f.start({ ...s, surfaceId: randomUUID() }, session.voiceChatRef)).toMatchObject({
    ok: false,
    error: { code: 'SESSION_STALE' },
  });
  expect(() =>
    adapter.host.event({
      v: 1,
      eventId: randomUUID(),
      session: { ...session, voiceChatRef: missing },
      seq: 2,
      type: 'inputApplied',
      payload: { inputId: randomUUID(), messageId: randomUUID() },
    }),
  ).toThrow();
});

it('does not end A for an invalid B takeover, terminal B replay or conflicting start identity', async () => {
  const f = await fixture();
  const surface = await f.surface();
  const oldRef = f.chat();
  const oldStartId = randomUUID();
  const old = await f.start(surface, oldRef, oldStartId);
  await f.connected(old.result.status.session);
  await f.end(surface, old.result.status.session);
  await vi.waitFor(() => expect(f.sessions.snapshot(old.result.status.session).finish).toBeDefined());
  const active = await f.start(surface);
  const session = active.result.status.session;
  const adapter = await f.connected(session);
  const otherSurface = await f.surface();
  const other = await f.start(otherSurface);
  await f.connected(other.result.status.session);
  expect(
    await f.start(surface, other.result.status.session.voiceChatRef, randomUUID(), { token: randomUUID() }),
  ).toMatchObject({ ok: false, error: { code: 'SESSION_CONFLICT' } });
  expect(f.sessions.snapshot(session).status.state).toBe('connected');
  expect(await f.start(surface, oldRef, oldStartId)).toMatchObject({
    ok: true,
    result: { status: { state: 'ended' } },
  });
  expect(f.sessions.snapshot(session).status.state).toBe('connected');
  expect(await f.start(surface, f.chat(), oldStartId)).toMatchObject({ ok: false, error: { code: 'ID_CONFLICT' } });
  expect(adapter.revoked).not.toHaveBeenCalled();
});

it('binds free B before A flush so a competing surface cannot steal the accepted switch', async () => {
  const f = await fixture();
  const surface = await f.surface();
  const first = await f.start(surface);
  const session = first.result.status.session;
  await f.connected(session);
  let release!: () => void;
  f.mode.beforeFlush = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const target = f.chat();
  const switching = f.start(surface, target);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  const rival = await f.surface();
  const competing = await f.start(rival, target);
  expect(competing.ok).toBe(false);
  expect(
    [...f.adapters.values()].some(
      (adapter) => adapter.bootstrap.session.voiceChatRef.voiceChatId === target.voiceChatId,
    ),
  ).toBe(false);
  f.mode.beforeFlush = async () => undefined;
  release();
  const result = await switching;
  expect(result.ok).toBe(true);
  await f.connected(result.result.status.session);
});

it('fences an assigned runtime when durable launch acknowledgement fails without duplicate adapter launch', async () => {
  const f = await fixture();
  f.database.db.exec(`CREATE TRIGGER reject_launch_ack BEFORE UPDATE ON voice_session_starts
    WHEN json_extract(OLD.record_json, '$.surfaceAdmission') IS NOT NULL
     AND json_extract(NEW.record_json, '$.surfaceAdmission') IS NULL
    BEGIN SELECT RAISE(ABORT, 'injected launch acknowledgement failure'); END`);
  const surface = await f.surface();
  const ref = f.chat();
  const startId = randomUUID();
  const rejected = await f.start(surface, ref, startId);
  expect(rejected).toMatchObject({ statusCode: 500 });
  const session = f.sessions.status(ref)!.session;
  await vi.waitFor(() => expect(f.sessions.snapshot(session).finish).toBeDefined(), { timeout: 5000 });
  expect(f.adapters.size).toBe(0);
  f.database.db.exec('DROP TRIGGER reject_launch_ack');
  expect(await f.start(surface, ref, startId)).toMatchObject({ ok: true, result: { status: { session } } });
  expect(f.adapters.size).toBe(0);
  const replacement = await f.start(surface, ref);
  await f.connected(replacement.result.status.session);
  expect(f.adapters.size).toBe(1);
});

it('holds a surface admission while B takeover is reserved and rejects C until B launches', async () => {
  const f = await fixture();
  const owner = await f.surface();
  const started = await f.start(owner);
  const session = started.result.status.session;
  await f.connected(session);
  let release!: () => void;
  f.mode.beforeFlush = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const surface = await f.surface();
  const startId = randomUUID();
  const challenge = await f.start(surface, session.voiceChatRef, startId);
  expect(
    await f.start(surface, session.voiceChatRef, startId, { token: challenge.error.context.takeover.token }),
  ).toMatchObject({ ok: true, result: { kind: 'reserved' } });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  const third = f.chat();
  expect(await f.start(surface, third)).toMatchObject({ ok: false, error: { code: 'SESSION_STALE' } });
  expect(f.sessions.status(third)).toBeUndefined();
  f.mode.beforeFlush = async () => undefined;
  release();
  await vi.waitFor(() =>
    expect(f.sessions.status(session.voiceChatRef)?.session.generation).toBe(session.generation + 1),
  );
  await f.connected(f.sessions.status(session.voiceChatRef)!.session);
});

it('ends A before launching B when B becomes available at its exact ending deadline', async () => {
  const f = await fixture();
  const surface = await f.surface();
  const first = await f.start(surface);
  const a = first.result.status.session;
  const adapter = await f.connected(a);
  const other = await f.surface();
  const second = await f.start(other);
  const b = second.result.status.session;
  await f.connected(b);
  f.mode.beforeFlush = () => new Promise<void>(() => undefined);
  await f.end(other, b);
  const clock = vi.spyOn(f.voiceGuard, 'now').mockReturnValue(f.sessions.snapshot(b).end!.deadline);
  f.mode.beforeFlush = async () => undefined;
  try {
    const switched = await f.start(surface, b.voiceChatRef);
    expect(switched.ok).toBe(true);
    expect(f.sessions.snapshot(a).finish).toBeDefined();
    expect(adapter.revoked).toHaveBeenCalledOnce();
    await f.connected(switched.result.status.session);
  } finally {
    clock.mockRestore();
  }
});

it.each(['expires', 'stops'] as const)(
  'abandons B after A ends when its surface %s before B finishes flushing',
  async (condition) => {
    const f = await fixture();
    const surface = await f.surface();
    const first = await f.start(surface);
    const a = first.result.status.session;
    await f.connected(a);
    const other = await f.surface();
    const second = await f.start(other);
    const b = second.result.status.session;
    const outgoing = await f.connected(b);
    let release!: () => void;
    const originalFlush = outgoing.adapter.flush;
    vi.spyOn(outgoing.adapter, 'flush').mockImplementation(async (request) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return originalFlush(request);
    });
    const startId = randomUUID();
    const conflict = await f.start(surface, b.voiceChatRef, startId);
    const reserved = await f.start(surface, b.voiceChatRef, startId, { token: conflict.error.context.takeover.token });
    expect(reserved).toMatchObject({ ok: true, result: { kind: 'reserved' } });
    expect(f.sessions.snapshot(a).finish).toBeDefined();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'), { timeout: 5000 });
    const now = Date.now();
    const clock = vi.spyOn(f.voiceGuard, 'now').mockReturnValue(now);
    const wallClock = condition === 'expires' ? vi.spyOn(Date, 'now').mockReturnValue(now + 60_001) : undefined;
    if (condition === 'stops') f.surfaces.stop();
    try {
      await vi.waitFor(
        () => {
          const row = f.database.db
            .prepare('SELECT record_json FROM voice_session_starts WHERE start_id = ?')
            .get(startId) as { record_json: string };
          expect(JSON.parse(row.record_json).abandoned).toBe(true);
        },
        { timeout: 5000 },
      );
    } finally {
      wallClock?.mockRestore();
      clock.mockRestore();
    }
    release();
    await vi.waitFor(() => expect(f.sessions.snapshot(b).finish).toBeDefined(), { timeout: 5000 });
    f.sessions.maintain();
    expect(f.sessions.status(b.voiceChatRef)?.session).toEqual(b);
    expect(f.sessions.snapshot(b).replacementStartId).toBeUndefined();
    expect(f.adapters.size).toBe(2);
  },
);

it('keeps an open partial reservation unsaved until timeout and never treats plugin failure as saved', async () => {
  const f = await fixture();
  const s = await f.surface();
  const first = await f.start(s);
  const session = first.result.status.session;
  const adapter = await f.connected(session);
  adapter.host.event({
    v: 1,
    eventId: randomUUID(),
    session,
    seq: ++adapter.seq,
    type: 'transcriptUpdated',
    payload: { utteranceId: randomUUID(), revision: 1, role: 'assistant', phase: 'partial', text: 'unfinished' },
  });
  await f.end(s, session);
  await vi.waitFor(() => expect(f.sessions.snapshot(session).finish?.outcome).toBe('timedOut'), { timeout: 3000 });
  expect(f.voiceRecords.read(session.voiceChatRef).entries[0].state).toBe('discarded');
  const next = await f.start(s, session.voiceChatRef);
  const active = next.result.status.session;
  const failed = await f.connected(active);
  failed.host.event({
    v: 1,
    eventId: randomUUID(),
    session: active,
    seq: ++failed.seq,
    type: 'pluginFailed',
    payload: { error: { code: 'PLUGIN_UNAVAILABLE', message: 'Dummy failed.', recovery: 'none' } },
  });
  await vi.waitFor(() => expect(f.sessions.snapshot(active).finish?.outcome).toBe('failed'));
});

it('revokes real callbacks on heartbeat timeout and rejects replayed heartbeats without extending the lease', async () => {
  const f = await fixture();
  const s = await f.surface();
  const started = await f.start(s);
  const session = started.result.status.session;
  const adapter = await f.connected(session);
  const event = { v: 1, eventId: randomUUID(), session, seq: 1, type: 'heartbeat', payload: {} };
  expect((await f.post('heartbeat', { handle: s.handle, event })).status).toBe(200);
  const lease = f.sessions.snapshot(session).leaseUntil;
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 5000);
  await f.post('heartbeat', { handle: s.handle, event });
  expect(f.sessions.snapshot(session).leaseUntil).toBe(lease);
  vi.mocked(Date.now).mockReturnValue(lease + 1);
  await vi.waitFor(() => expect(adapter.revoked).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(f.sessions.snapshot(session).finish?.outcome).toBe('failed'));
});

it('reads only the runtime registered credential slot, rejects stale reads and prevents plaintext checkpoint storage', async () => {
  const f = await fixture();
  const s = await f.surface();
  const started = await f.start(s);
  const session = started.result.status.session;
  const adapter = await f.connected(session);
  const owner = f.references.getChatOwner(session.voiceChatRef.voiceChatId)!;
  const account = 'voice-credential-' + randomUUID();
  const value = 'dummy-private-execution-value';
  f.store.set(account, value);
  f.database.db
    .prepare('INSERT INTO voice_credential_versions VALUES (?, ?, ?, ?, ?, ?)')
    .run(account, randomUUID(), randomUUID(), 'speech', 'credential', 'live');
  f.database.db
    .prepare('INSERT INTO voice_credential_references(owner_key, slot, account) VALUES (?, ?, ?)')
    .run(owner, 'speech', account);
  expect(await adapter.host.credential('speech')).toBe(value);
  await expect(adapter.host.credential('other')).rejects.toThrow();
  const writeId = randomUUID();
  const save = adapter.host.beginCheckpoint(writeId);
  expect(() =>
    save({
      writeId,
      expectedRevision: 0,
      formatVersion: 1,
      throughHistorySeq: 0,
      state: { nested: ['prefix-' + value] },
    }),
  ).toThrow();
  let release!: (value: string) => void;
  vi.spyOn(f.secrets, 'readVoiceCredentialVersion').mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
  );
  const pending = adapter.host.credential('speech');
  const replacement = 'voice-credential-' + randomUUID();
  f.database.db
    .prepare('INSERT INTO voice_credential_versions VALUES (?, ?, ?, ?, ?, ?)')
    .run(replacement, randomUUID(), randomUUID(), 'speech', 'credential', 'live');
  f.database.db
    .prepare('UPDATE voice_credential_references SET account = ? WHERE owner_key = ?')
    .run(replacement, owner);
  release(value);
  await expect(pending).rejects.toThrow();
  expect(JSON.stringify(f.database.db.prepare('SELECT * FROM voice_checkpoints').all())).not.toContain(value);
});

it.each(['hangup', 'takeover'] as const)(
  'never reports saved when the adapter fails during an admitted %s flush',
  async (reason) => {
    const f = await fixture();
    const s = await f.surface();
    const started = await f.start(s);
    const session = started.result.status.session;
    const adapter = await f.connected(session);
    adapter.host.event({
      v: 1,
      eventId: randomUUID(),
      session,
      seq: ++adapter.seq,
      type: 'transcriptUpdated',
      payload: { utteranceId: randomUUID(), revision: 1, role: 'assistant', phase: 'final', text: 'confirmed final' },
    });
    let release!: () => void;
    f.mode.beforeFlush = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    if (reason === 'hangup') await f.end(s, session);
    else {
      const challenger = await f.surface();
      const startId = randomUUID();
      const challenge = await f.start(challenger, session.voiceChatRef, startId);
      await f.start(challenger, session.voiceChatRef, startId, { token: challenge.error.context.takeover.token });
    }
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    adapter.host.event({
      v: 1,
      eventId: randomUUID(),
      session,
      seq: ++adapter.seq,
      type: 'pluginFailed',
      payload: { error: { code: 'PLUGIN_UNAVAILABLE', message: 'Ending producer failed.', recovery: 'none' } },
    });
    release();
    await vi.waitFor(() =>
      expect(f.states.load(session.voiceChatRef, f.sessions.binding(session), [1])?.revision).toBe(1),
    );
    expect(f.sessions.snapshot(session).finish).toBeUndefined();
    expect(f.sessions.status(session.voiceChatRef)?.session.generation).toBe(session.generation);
    await vi.waitFor(() => expect(f.sessions.snapshot(session).finish).toBeDefined(), { timeout: 3000 });
    expect(f.sessions.snapshot(session).finish).toMatchObject({
      outcome: 'timedOut',
      persistedStateRevision: 1,
      persistedHistorySeq: 1,
    });
    f.mode.beforeFlush = async () => undefined;
    if (reason === 'takeover')
      await vi.waitFor(() =>
        expect(f.sessions.status(session.voiceChatRef)?.session.generation).toBe(session.generation + 1),
      );
  },
);

it('latches an owned startup producer rejection after hangup before allowing its later flush to finish', async () => {
  const f = await fixture();
  const s = await f.surface();
  let reject!: (error: Error) => void;
  f.mode.afterStart = () =>
    new Promise<void>((_resolve, rejectStart) => {
      reject = rejectStart;
    });
  const started = await f.start(s);
  const session = started.result.status.session;
  await f.connected(session);
  await f.end(s, session);
  reject(new Error('Dummy start completion failed.'));
  await vi.waitFor(() => expect(f.sessions.snapshot(session).finish).toBeDefined(), { timeout: 3000 });
  expect(f.sessions.snapshot(session).finish).toMatchObject({
    outcome: 'timedOut',
    persistedStateRevision: 1,
    persistedHistorySeq: 0,
  });
});

it('allows a fulfilled startup producer to finish saved after hangup', async () => {
  const f = await fixture();
  let release!: () => void;
  f.mode.afterStart = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const surface = await f.surface();
  const started = await f.start(surface);
  const session = started.result.status.session;
  await f.connected(session);
  await f.end(surface, session);
  release();
  await vi.waitFor(() => expect(f.sessions.snapshot(session).finish?.outcome).toBe('saved'), { timeout: 3000 });
});

it.each(['hangup', 'takeover'] as const)('latches an actual input producer rejection during %s', async (reason) => {
  const f = await fixture();
  let reject!: (error: Error) => void;
  f.mode.beforeInput = () =>
    new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
  const surface = await f.surface();
  const started = await f.start(surface);
  const session = started.result.status.session;
  await f.connected(session);
  await f.post('text', {
    handle: surface.handle,
    session,
    call: {
      v: 1,
      callId: randomUUID(),
      op: 'submitText',
      params: { inputId: randomUUID(), text: 'claimed before failure' },
    },
  });
  await vi.waitFor(() => expect(reject).toBeTypeOf('function'));
  if (reason === 'hangup') await f.end(surface, session);
  else {
    const other = await f.surface();
    const startId = randomUUID();
    const challenge = await f.start(other, session.voiceChatRef, startId);
    await f.start(other, session.voiceChatRef, startId, { token: challenge.error.context.takeover.token });
  }
  const end = f.sessions.snapshot(session).end;
  reject(new Error('Actual input producer failed.'));
  await vi.waitFor(() =>
    expect(f.states.load(session.voiceChatRef, f.sessions.binding(session), [1])?.revision).toBe(1),
  );
  expect(f.sessions.snapshot(session).finish).toBeUndefined();
  expect(f.sessions.snapshot(session).end).toEqual(end);
  await vi.waitFor(() => expect(f.sessions.snapshot(session).finish?.outcome).toBe('timedOut'), { timeout: 3000 });
  expect(f.sessions.snapshot(session).finish).toMatchObject({ persistedStateRevision: 1, persistedHistorySeq: 1 });
  expect(f.inputs.forResume(session.voiceChatRef)[0].inputStatus).toBe('unknown');
});

it('observes an invalid ready watermark and forbids replacing its received sequence', async () => {
  const f = await fixture();
  f.mode.ready = false;
  const surface = await f.surface();
  const started = await f.start(surface);
  const session = started.result.status.session;
  await vi.waitFor(() => expect(f.adapters.has(session.sessionId)).toBe(true), { timeout: 5000 });
  const adapter = f.adapters.get(session.sessionId)!;
  const wrong = {
    v: 1,
    eventId: randomUUID(),
    session,
    seq: 1,
    type: 'pluginReady',
    payload: { throughHistorySeq: 900 },
  };
  expect(() => adapter.host.event(wrong)).toThrow();
  expect(
    f.database.db
      .prepare('SELECT seq, completed FROM voice_received_events WHERE session_id = ?')
      .all(session.sessionId),
  ).toEqual([{ seq: 1, completed: 0 }]);
  expect(() => adapter.host.event({ ...wrong, eventId: randomUUID(), payload: { throughHistorySeq: 0 } })).toThrow();
  expect(f.sessions.snapshot(session).status.state).toBe('starting');
});

it('keeps the expected ready head independent from the adapter mutable bootstrap', async () => {
  const f = await fixture();
  f.mode.beforeReady = (bootstrap) => {
    bootstrap.historyHeadSeq = 900;
  };
  const surface = await f.surface();
  const started = await f.start(surface);
  const session = started.result.status.session;
  await vi.waitFor(() => expect(f.adapters.has(session.sessionId)).toBe(true), { timeout: 5000 });
  expect(f.sessions.snapshot(session).status.state).not.toBe('connected');
  expect(
    f.database.db.prepare('SELECT completed FROM voice_received_events WHERE session_id = ?').all(session.sessionId),
  ).toEqual([{ completed: 0 }]);
});

it('uses only budgeted content reads while obtaining bootstrap and flush history heads', async () => {
  const f = await fixture();
  const read = vi.spyOn(f.voiceRecords, 'read');
  const surface = await f.surface();
  const started = await f.start(surface);
  const session = started.result.status.session;
  await f.connected(session);
  await f.end(surface, session);
  await vi.waitFor(() => expect(f.sessions.snapshot(session).finish).toBeDefined());
  expect(read.mock.calls.length).toBeGreaterThan(0);
  expect(read.mock.calls.every(([, check]) => typeof check === 'function')).toBe(true);
});

it.each(['starting', 'connected'] as const)(
  'denies active host reads at the exact %s deadline before maintenance',
  async (state) => {
    const f = await fixture();
    f.mode.ready = state === 'connected';
    const surface = await f.surface();
    const started = await f.start(surface);
    const session = started.result.status.session;
    await vi.waitFor(() => expect(f.adapters.has(session.sessionId)).toBe(true), { timeout: 5000 });
    const adapter = f.adapters.get(session.sessionId)!;
    const owner = f.references.getChatOwner(session.voiceChatRef.voiceChatId)!;
    const account = 'voice-credential-' + randomUUID();
    f.database.db
      .prepare('INSERT INTO voice_credential_versions VALUES (?, ?, ?, ?, ?, ?)')
      .run(account, randomUUID(), randomUUID(), 'speech', 'credential', 'live');
    f.database.db
      .prepare('INSERT INTO voice_credential_references(owner_key, slot, account) VALUES (?, ?, ?)')
      .run(owner, 'speech', account);
    let release!: (value: string) => void;
    const read = vi.spyOn(f.secrets, 'readVoiceCredentialVersion').mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const pending = adapter.host.credential('speech');
    const rejected = expect(pending).rejects.toThrow();
    const snapshot = f.sessions.snapshot(session);
    const clock = vi
      .spyOn(f.voiceGuard, 'now')
      .mockReturnValue(state === 'starting' ? snapshot.startDeadline : snapshot.leaseUntil);
    const maintenance = vi.spyOn(f.sessions, 'maintain').mockImplementation(() => undefined);
    try {
      release('late-secret');
      await rejected;
      await expect(adapter.host.credential('speech')).rejects.toThrow();
      expect(read).toHaveBeenCalledTimes(1);
      expect(() => adapter.host.inputs()).toThrow();
      await expect(
        adapter.host.history({
          v: 1,
          callId: randomUUID(),
          op: 'getChatHistory',
          params: { chatRef: { type: 'voice', ...session.voiceChatRef }, selection: { kind: 'all' } },
        }),
      ).rejects.toThrow();
    } finally {
      clock.mockRestore();
      maintenance.mockRestore();
    }
  },
);

it('recovers persisted ownership and sweeps terminal reservations before admitting a fresh runtime without replaying unknown input', async () => {
  let previous!: SessionRef;
  const inputId = randomUUID();
  const f = await fixture(({ chats, sessions, inputs, history, instanceId, directory }) => {
    const created = chats.create({
      createId: randomUUID(),
      projectRef: { instanceId, cwd: directory },
      title: 'Recovered',
      config: {
        pluginId: 'dummy',
        profileId: 'dummy',
        configSchemaVersion: 1,
        fixedConfig: {},
        mutableConfig: {},
        provenance: { pluginVersion: '1' },
      },
    });
    if (created.kind === 'idConflict') throw new Error('Fixture conflict');
    const old = sessions.start({
      voiceChatRef: created.chat.voiceChatRef,
      startId: randomUUID(),
      surfaceId: 'old-process',
    });
    if (old.kind !== 'assigned') throw new Error('Fixture assignment');
    previous = old.status.session;
    const authority = sessions.binding(previous);
    sessions.ready(authority);
    inputs.submit(authority, { inputId, text: 'uncertain previous input' });
    inputs.claimApplication(authority, inputId);
    history.transcript(authority, {
      utteranceId: randomUUID(),
      revision: 1,
      role: 'assistant',
      phase: 'partial',
      text: 'unfinished old partial',
    });
  });
  expect(f.sessions.snapshot(previous).finish?.outcome).toBe('failed');
  expect(f.voiceRecords.read(previous.voiceChatRef).entries[1].state).toBe('discarded');
  expect(f.adapters.size).toBe(0);
  const surface = await f.surface();
  const current = await f.start(surface, previous.voiceChatRef);
  const adapter = await f.connected(current.result.status.session);
  expect(current.result.status.session.generation).toBeGreaterThan(previous.generation);
  expect(adapter.host.inputs()[0]).toMatchObject({ inputId, inputStatus: 'unknown' });
  expect(adapter.seen).toHaveLength(0);
  await f.app.close();
  const reopened = new DatabaseService({ dataDir: f.directory });
  try {
    const guard = new VoiceSessionWriteGuard(reopened, { now: () => Date.now() });
    const history = new VoiceHistoryRepository(reopened, guard);
    expect(new VoiceInputRepository(reopened, guard, history).forResume(previous.voiceChatRef)[0]).toMatchObject({
      inputId,
      inputStatus: 'unknown',
    });
  } finally {
    reopened.onApplicationShutdown();
  }
});
