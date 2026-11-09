import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_HISTORY_LIMITS,
  GetChatCapabilitiesReplySchema,
  GetChatHistoryReplySchema,
  GetStoredToolOutputReplySchema,
  SearchChatHistoryReplySchema,
  VOICE_CONTRACT_HASHES,
} from '@pi-kit/protocol';
import { historyApiFixture } from './history-api.fixture';

const fixtures: Awaited<ReturnType<typeof historyApiFixture>>[] = [];
async function fixture() {
  const result = await historyApiFixture('local');
  fixtures.push(result);
  return result;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0).reverse()) await fixture.close();
});

describe('authenticated history HTTP contract', () => {
  it('keeps outer 400/401 separate from validated inner errors and advertises only work history', async () => {
    const f = await fixture();
    expect((await f.post('/api/chat-history/read', f.readCall(), { authorization: '' })).status).toBe(401);
    const malformed = await f.post('/api/chat-history/read', { ...f.readCall(), principalId: 'forged' });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ statusCode: 400 });
    const response = await f.post('/api/chat-history/capabilities', {
      v: 1,
      callId: randomUUID(),
      op: 'getChatCapabilities',
      params: {},
    });
    expect(response.status).toBe(200);
    const capabilities = GetChatCapabilitiesReplySchema.parse(await response.json());
    expect(capabilities).toMatchObject({
      ok: true,
      result: {
        ownerInstanceId: f.instances.instanceId,
        historySources: ['work'],
        contracts: VOICE_CONTRACT_HASHES.filter(({ name }) => name === 'C-0' || name === 'C-H'),
      },
    });
    f.projects.forgetWorkspace(f.config.defaultCwd);
    const denied = await f.post('/api/chat-history/read', f.readCall());
    expect(denied.status).toBe(200);
    expect(GetChatHistoryReplySchema.parse(await denied.json())).toMatchObject({
      ok: false,
      error: { code: 'ACCESS_DENIED', recovery: 'none' },
    });
  });

  it('uses the actual selected branch and worker for paging, search and stored output', async () => {
    const f = await fixture();
    const first = GetChatHistoryReplySchema.parse(await (await f.post('/api/chat-history/read', f.readCall())).json());
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error.message);
    expect(first.result.items).toHaveLength(50);
    expect(first.result.items[0].text).toBe('selected 0');
    expect(JSON.stringify(first)).not.toContain('excluded other branch');
    const next = GetChatHistoryReplySchema.parse(
      await (await f.post('/api/chat-history/read', f.readCall(first.result.nextCursor))).json(),
    );
    expect(next).toMatchObject({ ok: true, result: { snapshotId: first.result.snapshotId } });
    if (!next.ok) throw new Error(next.error.message);
    expect(next.result.items.map(({ text }) => text)).toEqual(
      Array.from({ length: 10 }, (_, index) => `selected ${index + 50}`),
    );
    const search = SearchChatHistoryReplySchema.parse(
      await (
        await f.post('/api/chat-history/search', {
          v: 1,
          callId: randomUUID(),
          op: 'searchChatHistory',
          params: { chatRef: f.chatRef, query: 'SELECTED 25', before: 1, after: 1 },
        })
      ).json(),
    );
    expect(search).toMatchObject({
      ok: true,
      result: { items: [{ text: 'selected 24' }, { text: 'selected 25' }, { text: 'selected 26' }] },
    });
    const output = GetStoredToolOutputReplySchema.parse(
      await (
        await f.post('/api/chat-history/tool-output', {
          v: 1,
          callId: randomUUID(),
          op: 'getStoredToolOutput',
          params: { chatRef: f.chatRef, entryId: 'stored' },
        })
      ).json(),
    );
    expect(output).toMatchObject({ ok: true, result: { text: 'stored output', complete: true } });
    f.clock.now = CHAT_HISTORY_LIMITS.cursorMilliseconds;
    const expired = GetChatHistoryReplySchema.parse(
      await (await f.post('/api/chat-history/read', f.readCall(first.result.nextCursor))).json(),
    );
    expect(expired).toMatchObject({ ok: false, error: { code: 'CURSOR_EXPIRED', recovery: 'restartHistory' } });
  });

  it('checks current project access after asynchronous source and worker waits', async () => {
    const f = await fixture();
    for (const boundary of ['read', 'project'] as const) {
      f.projects.touchWorkspace(f.config.defaultCwd);
      const originalRead = f.source.read.bind(f.source);
      const originalProject = f.source.project.bind(f.source);
      const spy =
        boundary === 'read'
          ? vi.spyOn(f.source, 'read').mockImplementationOnce(async (...args) => {
              const result = await originalRead(...args);
              f.projects.forgetWorkspace(f.config.defaultCwd);
              return result;
            })
          : vi.spyOn(f.source, 'project').mockImplementationOnce(async (...args) => {
              const result = await originalProject(...args);
              f.projects.forgetWorkspace(f.config.defaultCwd);
              return result;
            });
      const reply = GetChatHistoryReplySchema.parse(
        await (await f.post('/api/chat-history/read', f.readCall())).json(),
      );
      expect(reply).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
      spy.mockRestore();
    }
  });

  it('rejects malformed outbound values even with the production serializer configured to pass raw replies', async () => {
    const f = await fixture();
    vi.spyOn(f.history, 'get').mockResolvedValueOnce({ secret: 'must not escape' } as never);
    const response = await f.post('/api/chat-history/read', f.readCall());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('must not escape');
  });

  it('returns HISTORY_CHANGED with restart recovery when a selected prefix changes', async () => {
    const f = await fixture();
    const first = GetChatHistoryReplySchema.parse(await (await f.post('/api/chat-history/read', f.readCall())).json());
    if (!first.ok) throw new Error(first.error.message);
    f.entries[0] = { ...f.entries[0], message: { role: 'user', content: 'changed selected prefix' } };
    const reply = GetChatHistoryReplySchema.parse(
      await (await f.post('/api/chat-history/read', f.readCall(first.result.nextCursor))).json(),
    );
    expect(reply).toMatchObject({ ok: false, error: { code: 'HISTORY_CHANGED', recovery: 'restartHistory' } });
  });
});
