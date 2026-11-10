import type { ChatRef, HistoryItem } from '@pi-kit/protocol';
import { CHAT_HISTORY_LIMITS, GetChatHistoryReplySchema, SearchChatHistoryReplySchema } from '@pi-kit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { ChatHistoryService } from './chat-history.service';
import { HistoryCursorStore } from './history-cursors';
import { HistoryError } from './history-errors';
import { HistorySnapshots, type HistorySource } from './history-snapshots';

const key = Buffer.alloc(32, 3);
const chatRef = { type: 'work', instanceId: '7fc915e5-177b-497f-9d7b-2d2e9c6e0093', threadId: 'thread' } as const;
const callId = '3c71b48d-5ca7-4c3e-a9eb-9b3bb48c2bc9';
const item = (id: number, text = `message ${id}`, timestamp?: string): HistoryItem => ({
  id: String(id),
  sourceEntryId: `entry-${id}`,
  type: 'message',
  role: 'user',
  text,
  ...(timestamp === undefined ? {} : { timestamp }),
});

function fixture(items: HistoryItem[], clock = { now: 0 }) {
  let denied = false;
  const access = {
    authorize: vi.fn((_ref: ChatRef) => {
      if (denied) throw Object.assign(new Error('Denied'), { code: 'ACCESS_DENIED' });
      return { principalId: 'principal', connectionId: 'connection', ownerInstanceId: chatRef.instanceId };
    }),
  };
  const sourceState = {
    items,
    identity: { session: 'thread', file: 'file' } as { session: string; file?: string },
    generation: 0,
  };
  const source: HistorySource<HistoryItem> = {
    read: vi.fn(async () => ({
      identity: sourceState.identity,
      generation: sourceState.generation,
      entries: sourceState.items,
    })),
    project: (entries) => [...entries],
  };
  let policy = 'unchanged';
  const makeService = () =>
    new ChatHistoryService(
      new HistorySnapshots(new HistoryCursorStore(key, () => clock.now), () => ({ patterns: [], identity: policy })),
      source,
    );
  const service = makeService();
  const get = (count: number, cursor?: string, using = service) =>
    using.get(access, {
      v: 1,
      callId,
      op: 'getChatHistory',
      params: { chatRef, selection: { kind: 'latest', count }, cursor },
    });
  const backward = (cursor?: string, before?: string) =>
    service.get(access, {
      v: 1,
      callId,
      op: 'getChatHistory',
      params: { chatRef, selection: { kind: 'backward', before }, cursor },
    });
  const search = (query: string, options: Partial<Parameters<typeof service.search>[1]['params']> = {}) =>
    service.search(access, {
      v: 1,
      callId,
      op: 'searchChatHistory',
      params: { chatRef, query, before: 1, after: 1, ...options },
    });
  return {
    access,
    source,
    sourceState,
    get,
    backward,
    search,
    makeService,
    deny: () => (denied = true),
    setPolicy: (value: string) => (policy = value),
  };
}

const messages = (count: number) => Array.from({ length: count }, (_, index) => item(index + 1));
const ids = (items: HistoryItem[]) => items.map(({ id }) => id);

describe('stable chat history', () => {
  it.each(['access', 'policy', 'source'] as const)('rechecks %s after asynchronous projection', async (change) => {
    const { get, source, sourceState, deny, setPolicy } = fixture(messages(55));
    const read = source.read;
    source.read = async (ref, budget) => {
      const branch = await read(ref, budget);
      return {
        ...branch,
        assertCurrent() {
          if (branch.generation !== sourceState.generation) throw new HistoryError('HISTORY_CHANGED');
        },
      };
    };
    source.project = async (entries) => {
      if (change === 'access') deny();
      if (change === 'policy') setPolicy('changed');
      if (change === 'source') sourceState.generation++;
      return [...entries];
    };
    await expect(get(55)).rejects.toMatchObject({ code: change === 'access' ? 'ACCESS_DENIED' : 'HISTORY_CHANGED' });
  });

  it('takes the latest 73 once, ascending, and keeps the next page fixed when descendants append', async () => {
    const { get, sourceState } = fixture(messages(120));
    const first = await get(73);
    expect(ids(first.items)).toEqual(ids(messages(120).slice(47, 97)));
    expect(first.nextCursor).toBeTruthy();
    sourceState.items.push(item(121));
    const second = await get(73, first.nextCursor);
    expect(second).toEqual({ chatRef, snapshotId: first.snapshotId, items: messages(120).slice(97) });
    await expect(get(73, first.nextCursor)).resolves.toEqual(second);
  });

  it('pages from the latest edge with chronological rows, keeping an older cursor stable across appends', async () => {
    const { backward, sourceState } = fixture(messages(120));
    const latest = await backward();
    expect(latest.items).toEqual(messages(120).slice(70));
    expect(latest.nextCursor).toBeTruthy();
    sourceState.items.push(item(121));
    const older = await backward(latest.nextCursor);
    expect(older.items).toEqual(messages(70).slice(20));
    expect(older.nextCursor).toBeTruthy();
    expect(await backward(older.nextCursor)).toEqual({
      chatRef,
      snapshotId: latest.snapshotId,
      items: messages(20),
    });
    expect((await backward(undefined, '71')).items).toEqual(older.items);
    expect((await backward(undefined, '1')).items).toEqual([]);
  });

  it('uses full Unicode folding, NFC, literal matching, range clipping and ordered deduplicated context', async () => {
    const { search } = fixture([
      item(1, 'outside'),
      item(2, 'Straße [.]'),
      item(3, 'context'),
      item(4, 'STRASSE [.]'),
      item(5, 'outside'),
    ]);
    const result = await search('  STRASSE [.]  ', {
      range: { kind: 'messages', from: '2', to: '5' },
      before: 5,
      after: 5,
    });
    expect(ids(result.items)).toEqual(['2', '3', '4']);
    expect(result.hits).toEqual([
      { id: '2', beforeIds: [], afterIds: ['3', '4'] },
      { id: '4', beforeIds: ['2', '3'], afterIds: [] },
    ]);
    expect(SearchChatHistoryReplySchema.safeParse({ v: 1, callId, ok: true, result }).success).toBe(true);
    const unicode = fixture([item(1, 'CAFE\u0301 ﬃ Σς ᲊ'), item(2, 'CAFE'), item(3, 'İ')]);
    expect((await unicode.search('café FFI σσ Ᲊ', { before: 0, after: 0 })).hits.map(({ id }) => id)).toEqual(['1']);
    expect((await unicode.search('i\u0307', { before: 0, after: 0 })).hits.map(({ id }) => id)).toEqual(['3']);
    expect((await unicode.search('unmatched')).hits).toEqual([]);
    const boundary = fixture([item(1, `${'.'.repeat(4094)}ß𐐀ß`)]);
    expect((await boundary.search('s𐐨s')).hits.map(({ id }) => id)).toEqual(['1']);
  });

  it('uses exact fractional timestamp comparisons and excludes missing times from context', async () => {
    const { search } = fixture([
      item(1, 'target', '2025-01-01T00:00:00.12340Z'),
      item(2, 'missing'),
      item(3, 'later', '2025-01-01T00:00:00.12341Z'),
      item(4, 'target', '2025-01-01T00:00:00.12342Z'),
    ]);
    const range = { kind: 'time', from: '2025-01-01T02:00:00.1234+02:00', to: '2025-01-01T00:00:00.12342Z' } as const;
    const result = await search('target', { range });
    expect(ids(result.items)).toEqual(['1', '3']);
    expect(result.hits).toEqual([{ id: '1', beforeIds: [], afterIds: ['3'] }]);
    expect(
      await search('target', { range: { kind: 'time', from: range.from, to: '2025-01-01T00:00:00.123400Z' } }),
    ).toMatchObject({ items: [], hits: [] });
    await expect(search('target', { range: { kind: 'messages', from: '3', to: '1' } })).rejects.toMatchObject({
      code: 'INVALID_RANGE',
    });
    await expect(search('target', { range: { kind: 'messages', from: 'absent' } })).rejects.toMatchObject({
      code: 'INVALID_RANGE',
    });
  });

  it('clips a search to four hits and keeps already-issued pages repeatable', async () => {
    const { search } = fixture(messages(20));
    const first = await search('message');
    const next = await search('MESSAGE', { cursor: first.nextCursor });
    expect(first.hits.map(({ id }) => id)).toEqual(['1', '2', '3', '4']);
    expect(next.hits.map(({ id }) => id)).toEqual(['5', '6', '7', '8']);
    expect(ids(next.items)).toEqual(['4', '5', '6', '7', '8', '9']);
    await expect(search('message', { cursor: first.nextCursor })).resolves.toEqual(next);
  });

  it('returns at most 44 distinct context items when hit neighborhoods do not overlap', async () => {
    const items = messages(60);
    for (const index of [5, 16, 27, 38, 49]) items[index].text = 'needle';
    const { search } = fixture(items);
    const page = await search('needle', { before: 5, after: 5 });
    expect(ids(page.items)).toEqual(ids(items.slice(0, 44)));
    expect(page.hits.map(({ id }) => id)).toEqual(['6', '17', '28', '39']);
    expect(page.nextCursor).toBeDefined();
  });

  it('shrinks pages for the exact reply envelope and refuses indivisible large items or hits', async () => {
    const bytes = CHAT_HISTORY_LIMITS.replyBytes;
    const text = '🌲'.repeat(Math.floor(bytes / 8));
    const { get, search } = fixture([item(1, text), item(2, text), item(3, 'target')]);
    const page = await get(3);
    expect(ids(page.items)).toEqual(['1']);
    expect(GetChatHistoryReplySchema.safeParse({ v: 1, callId, ok: true, result: page }).success).toBe(true);
    await expect(search('target', { before: 2 })).rejects.toMatchObject({ code: 'HISTORY_LIMIT_EXCEEDED' });
    await expect(fixture([item(1, '"'.repeat(bytes / 2))]).get(1)).rejects.toMatchObject({
      code: 'HISTORY_LIMIT_EXCEEDED',
    });
  });

  it.each(['edit', 'reorder', 'navigation', 'source', 'policy', 'metadata'] as const)(
    'invalidates a snapshot after %s',
    async (change) => {
      const { get, sourceState, setPolicy } = fixture(messages(55));
      const { nextCursor } = await get(55);
      if (change === 'edit') sourceState.items[0].text = 'edited';
      if (change === 'reorder')
        [sourceState.items[0], sourceState.items[1]] = [sourceState.items[1], sourceState.items[0]];
      if (change === 'navigation') sourceState.generation += 2;
      if (change === 'source') sourceState.identity = { ...sourceState.identity, file: 'replacement' };
      if (change === 'policy') setPolicy('changed');
      if (change === 'metadata')
        sourceState.items[0].toolOutputs = [
          { entryId: 'tool', toolName: 'bash', isError: false, storedTruncated: false },
        ];
      await expect(get(55, nextCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED', recovery: 'restartHistory' });
    },
  );

  it('treats a fileless live branch acquiring a persisted file as a different source identity', async () => {
    const { get, sourceState } = fixture(messages(55));
    sourceState.identity = { session: 'thread' };
    const { nextCursor } = await get(55);
    expect(nextCursor).toBeDefined();
    sourceState.identity = { session: 'thread', file: 'new-file' };
    await expect(get(55, nextCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
  });

  it('rejects a projected ID collision across pages before issuing the first page', async () => {
    const { get, source } = fixture(messages(55));
    source.project = (entries) => entries.map((entry, index) => (index === 54 ? { ...entry, id: '1' } : entry));
    await expect(get(55)).rejects.toMatchObject({ code: 'HISTORY_CORRUPT' });
  });

  it('checks access before cursor validity, scopes cursors to their filters and connection, and classifies restart expiry', async () => {
    const { get, access, deny, makeService, search } = fixture(messages(55));
    const cursor = (await get(55)).nextCursor!;
    await expect(get(54, cursor)).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    await expect(search('message', { cursor })).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    await expect(get(55, `${cursor}x`)).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    await expect(get(55, `${cursor.slice(0, -1)}${cursor.at(-1) === 'A' ? 'B' : 'A'}`)).rejects.toMatchObject({
      code: 'INVALID_CURSOR',
    });
    await expect(get(55, `${cursor}\n`)).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
    await expect(get(55, cursor, makeService())).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
    access.authorize.mockReturnValueOnce({
      principalId: 'principal',
      connectionId: 'other',
      ownerInstanceId: chatRef.instanceId,
    });
    await expect(get(55, cursor)).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    deny();
    await expect(get(55, 'garbage')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('checks access again after an asynchronous branch read and before exporting results', async () => {
    const { get, deny, source } = fixture(messages(55));
    const read = source.read;
    vi.mocked(read).mockImplementationOnce(async (ref, budget) => {
      const branch = await read(ref, budget);
      deny();
      return branch;
    });
    await expect(get(55)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('expires from the first page and evicts the oldest state per principal', async () => {
    const clock = { now: 0 };
    const { get } = fixture(messages(120), clock);
    const oldest = (await get(120)).nextCursor;
    for (let index = 0; index < CHAT_HISTORY_LIMITS.cursorsPerPrincipal - 1; index++) await get(120);
    clock.now = CHAT_HISTORY_LIMITS.cursorMilliseconds - 1;
    const next = (await get(120, oldest)).nextCursor;
    await expect(get(120, oldest)).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
    clock.now++;
    await expect(get(120, next)).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
  });

  it('rejects an oversized selected scan, including text outside the requested latest selection', async () => {
    await expect(fixture(messages(CHAT_HISTORY_LIMITS.scanEntries + 1)).get(1)).rejects.toMatchObject({
      code: 'HISTORY_LIMIT_EXCEEDED',
    });
    const text = 'x'.repeat(CHAT_HISTORY_LIMITS.scanTextBytes / 64);
    const { get } = fixture(Array.from({ length: 65 }, (_, index) => item(index + 1, text)));
    await expect(get(1)).rejects.toMatchObject({ code: 'HISTORY_LIMIT_EXCEEDED' });
  });

  it('aborts waiting for a source that has exceeded the scan deadline', async () => {
    vi.useFakeTimers();
    try {
      const { get, source } = fixture(messages(55));
      vi.mocked(source.read).mockImplementationOnce(() => new Promise(() => undefined));
      const result = expect(get(55)).rejects.toMatchObject({ code: 'HISTORY_LIMIT_EXCEEDED' });
      await vi.advanceTimersByTimeAsync(CHAT_HISTORY_LIMITS.scanMilliseconds);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });
});
