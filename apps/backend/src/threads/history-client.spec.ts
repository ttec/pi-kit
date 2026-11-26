import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { historyCapabilities, historyRead, historySearch, historyToolOutput } from '@pi-kit/api/generated';
import {
  GetChatCapabilitiesReplySchema,
  GetChatHistoryReplySchema,
  GetStoredToolOutputReplySchema,
  SearchChatHistoryReplySchema,
} from '@pi-kit/protocol';
import { historyApiFixture, pairHistoryFixtures } from './history-api.fixture';

const fixtures: Awaited<ReturnType<typeof historyApiFixture>>[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) await fixture.close();
});

describe('generated history client against the actual HTTP boundary', () => {
  it('serializes all four generated request models and preserves outer Problems separately from inner errors', async () => {
    const f = await historyApiFixture('sdk');
    fixtures.push(f);
    const connection = { baseUrl: f.url, auth: f.config.token };
    const capability = await historyCapabilities({
      ...connection,
      body: { v: 1, callId: randomUUID(), op: 'getChatCapabilities', params: {} },
    });
    expect(GetChatCapabilitiesReplySchema.parse(capability.data)).toMatchObject({
      ok: true,
      result: { historySources: ['work'] },
    });
    const first = GetChatHistoryReplySchema.parse((await historyRead({ ...connection, body: f.readCall() })).data);
    if (!first.ok) throw new Error(first.error.message);
    expect(first.result.items).toHaveLength(50);
    const next = GetChatHistoryReplySchema.parse(
      (await historyRead({ ...connection, body: f.readCall(first.result.nextCursor) })).data,
    );
    expect(next).toMatchObject({ ok: true, result: { snapshotId: first.result.snapshotId } });
    const search = await historySearch({
      ...connection,
      body: {
        v: 1,
        callId: randomUUID(),
        op: 'searchChatHistory',
        params: { chatRef: f.chatRef, query: 'selected 25' },
      },
    });
    expect(SearchChatHistoryReplySchema.parse(search.data)).toMatchObject({
      ok: true,
      result: { hits: [{ id: 'entry-25' }] },
    });
    const output = await historyToolOutput({
      ...connection,
      body: {
        v: 1,
        callId: randomUUID(),
        op: 'getStoredToolOutput',
        params: { chatRef: f.chatRef, entryId: 'stored' },
      },
    });
    expect(GetStoredToolOutputReplySchema.parse(output.data)).toMatchObject({
      ok: true,
      result: { text: 'stored output' },
    });
    const unauthenticated = await historyRead({ ...connection, auth: 'wrong', body: f.readCall() });
    expect(unauthenticated.response?.status).toBe(401);
    expect(unauthenticated.error).toMatchObject({ statusCode: 401 });
    const invalid = await historyRead({ ...connection, body: { ...f.readCall(), actor: 'forged' } as never });
    expect(invalid.response?.status).toBe(400);
    expect(invalid.error).toMatchObject({ statusCode: 400 });
    await f.projects.forgetWorkspace(f.config.defaultCwd);
    const denied = await historyRead({ ...connection, body: f.readCall() });
    expect(denied.response?.status).toBe(200);
    expect(GetChatHistoryReplySchema.parse(denied.data)).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
  });

  it('uses the generated client to retrieve the intended paired owner branch without destination fallback', async () => {
    const addresses = new Map<string, string>();
    const a = await historyApiFixture('sdk-origin', addresses);
    fixtures.push(a);
    const b = await historyApiFixture('sdk-owner', addresses);
    fixtures.push(b);
    await pairHistoryFixtures(a, b);
    const reply = await historyRead({ baseUrl: a.url, auth: a.config.token, body: b.readCall() });
    const page = GetChatHistoryReplySchema.parse(reply.data);
    expect(page).toMatchObject({ ok: true, result: { chatRef: b.chatRef } });
    if (!page.ok) throw new Error(page.error.message);
    expect(page.result.items).toHaveLength(50);
    expect(page.result.items[0].text).toBe('selected 0');
    await a.peerRecords.revoke(b.instances.instanceId, false);
    const revoked = await historyRead({ baseUrl: a.url, auth: a.config.token, body: b.readCall() });
    expect(GetChatHistoryReplySchema.parse(revoked.data)).toMatchObject({
      ok: false,
      error: { code: 'ACCESS_DENIED' },
    });
  });
});
