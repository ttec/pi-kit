import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { GetChatHistoryReplySchema, SearchChatHistoryReplySchema } from '@pi-kit/protocol';
import { historyApiFixture, pairHistoryFixtures } from '../threads/history-api.fixture';
import { VoiceSessionRepository } from '../db/voice-session.repository';
import { VoiceConversationReceiptRepository } from '../db/voice-conversation-receipt.repository';
import { VoiceInputRepository } from '../db/voice-input.repository';
import { VoiceStateRepository } from '../db/voice-state.repository';
import { gatewayCall, phone } from '../threads/history-gateway.fixture';

const fixtures: Awaited<ReturnType<typeof historyApiFixture>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0).reverse()) await fixture.close();
});
async function pair() {
  const addresses = new Map<string, string>();
  const a = await historyApiFixture('voice-origin', addresses, true);
  fixtures.push(a);
  const b = await historyApiFixture('voice-owner', addresses, true);
  fixtures.push(b);
  await pairHistoryFixtures(a, b);
  const created = await b.voiceChats.create({
    createId: randomUUID(),
    projectRef: { instanceId: b.instances.instanceId, cwd: b.directory },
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
  if (created.kind === 'idConflict') throw new Error('Fixture conflict');
  const ref = created.chat.voiceChatRef;
  const receipts = new VoiceConversationReceiptRepository(b.database, b.voiceGuard, b.voiceRecords);
  const sessions = new VoiceSessionRepository(b.database, b.voiceGuard, receipts);
  const start = await sessions.start({ startId: randomUUID(), voiceChatRef: ref, surfaceId: 'fixture' });
  if (start.kind !== 'assigned') throw new Error('Fixture assignment');
  const authority = await sessions.binding(start.status.session);
  await sessions.ready(authority);
  const inputs = new VoiceInputRepository(b.database, b.voiceGuard, b.voiceRecords);
  for (let index = 0; index < 60; index++)
    await inputs.submit(authority, { inputId: randomUUID(), text: `voice item ${index}` });
  new VoiceStateRepository(b.database, b.voiceGuard, b.voiceRecords).save(authority, {
    writeId: randomUUID(),
    expectedRevision: 0,
    formatVersion: 1,
    throughHistorySeq: 60,
    state: { privateOperational: 'never export' },
  });
  const call = (cursor?: string) => ({
    v: 1 as const,
    callId: randomUUID(),
    op: 'getChatHistory' as const,
    params: {
      chatRef: { type: 'voice' as const, ...ref },
      selection: { kind: 'all' as const },
      ...(cursor ? { cursor } : {}),
    },
  });
  const read = async (owner = a, cursor?: string) =>
    GetChatHistoryReplySchema.parse(await (await owner.post('/api/chat-history/read', call(cursor))).json());
  return { a, b, authority, inputs, ref, call, read };
}

it('dispatches both sources through actual local and paired controllers with append-stable pages and search', async () => {
  const f = await pair();
  const local = await f.read(f.b);
  const remote = await f.read();
  if (!local.ok || !remote.ok) throw new Error('Expected history');
  expect(remote.result.items).toEqual(local.result.items);
  expect(remote.result.items).toHaveLength(50);
  expect(JSON.stringify(remote)).not.toContain('privateOperational');
  expect(await f.read(f.a, local.result.nextCursor)).toMatchObject({ ok: false, error: { code: 'CURSOR_MISMATCH' } });
  await f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'newer append' });
  const second = await f.read(f.a, remote.result.nextCursor);
  expect(second).toMatchObject({ ok: true, result: { snapshotId: remote.result.snapshotId } });
  if (!second.ok) throw new Error('Expected continuation');
  expect(second.result.items).toHaveLength(10);
  const search = SearchChatHistoryReplySchema.parse(
    await (
      await f.a.post('/api/chat-history/search', {
        v: 1,
        callId: randomUUID(),
        op: 'searchChatHistory',
        params: { chatRef: f.call().params.chatRef, query: 'voice item 59', before: 0, after: 0 },
      })
    ).json(),
  );
  expect(search).toMatchObject({ ok: true });
  expect(JSON.stringify(search)).toContain('voice item 59');
  const work = GetChatHistoryReplySchema.parse(await (await f.a.post('/api/chat-history/read', f.b.readCall())).json());
  expect(work).toMatchObject({ ok: true });
});

it('rechecks paired access during voice projection and rejects included-prefix edits', async () => {
  const f = await pair();
  const first = await f.read();
  if (!first.ok) throw new Error('Expected page');
  await f.b.database.db
    .prepare('UPDATE voice_history SET row_revision = row_revision + 1 WHERE chat_id = ? AND history_seq = 1')
    .run(f.ref.voiceChatId);
  expect(await f.read(f.a, first.result.nextCursor)).toMatchObject({ ok: false, error: { code: 'HISTORY_CHANGED' } });
  const original = f.b.voiceSource.project.bind(f.b.voiceSource);
  vi.spyOn(f.b.voiceSource, 'project').mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    await f.b.peerRecords.revoke(f.a.instances.instanceId, false);
    return result;
  });
  expect(await f.read()).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
  expect(await f.read()).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
});

it('preserves actual paired-device authority and cancellation while reading another voice chat', async () => {
  const f = await pair();
  const device = await phone(f.a);
  const path = '/api/instances/' + f.b.instances.instanceId + '/proxy/api/chat-history/read';
  const first = GetChatHistoryReplySchema.parse((await gatewayCall(f.a, path, 'POST', f.call(), device.headers)).body);
  expect(first).toMatchObject({ ok: true });
  const other = await phone(f.a);
  if (!first.ok) throw new Error('Expected voice history');
  expect(
    GetChatHistoryReplySchema.parse(
      (await gatewayCall(f.a, path, 'POST', f.call(first.result.nextCursor), other.headers)).body,
    ),
  ).toMatchObject({ ok: false, error: { code: 'CURSOR_MISMATCH' } });
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.b.voiceSource.read.bind(f.b.voiceSource);
  vi.spyOn(f.b.voiceSource, 'read').mockImplementationOnce(async (...args) => {
    entered();
    await gate;
    return await original(...args);
  });
  const pending = gatewayCall(f.a, path, 'POST', f.call(), device.headers);
  const outcome = pending.then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );
  await waiting;
  await f.a.gateway.revoke(device.id);
  release();
  expect(await outcome).toHaveProperty('error');
});
