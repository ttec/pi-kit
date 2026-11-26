import { describe, expect, it } from 'vitest';
import {
  GetChatHistoryCallSchema,
  GetChatHistoryReplySchema,
  GetStoredToolOutputCallSchema,
  GetStoredToolOutputReplySchema,
  HistoryPageSchema,
  HistoryItemSchema,
  HistoryHandoffV2Schema,
  HistoryRangeSchema,
  SearchChatHistoryCallSchema,
  SearchChatHistoryReplySchema,
  SearchPageSchema,
  ToolOutputPageSchema,
} from './chat-history';

const instanceId = '11111111-1111-4111-8111-111111111111';
const callId = '33333333-3333-4333-8333-333333333333';
const chatRef = { type: 'work', instanceId, threadId: 'imported-thread' };
const voiceRef = { type: 'voice', instanceId, voiceChatId: '22222222-2222-4222-8222-222222222222' };
const item = (id: string) => ({ id, sourceEntryId: id.split(':')[0], type: 'message', role: 'assistant', text: id });
const page = { chatRef, snapshotId: 'snapshot-1', items: [item('a'), item('a:2')] };
const historyCall = {
  v: 1,
  callId,
  op: 'getChatHistory',
  params: { chatRef, selection: { kind: 'latest', count: 73 } },
};
const searchCall = { v: 1, callId, op: 'searchChatHistory', params: { chatRef, query: 'text' } };
const toolPage = {
  chatRef,
  snapshotId: 'snapshot-1',
  entryId: 'tool-1',
  toolName: 'bash',
  isError: false,
  storedTruncated: true,
  text: 'visible output',
  offset: 0,
  nextOffset: 14,
  complete: true,
};

describe('bounded history requests', () => {
  it('bounds the trimmed query before NFC can compose multiple code points', () => {
    expect(
      SearchChatHistoryCallSchema.safeParse({ ...searchCall, params: { chatRef, query: 'e\u0301'.repeat(512) } })
        .success,
    ).toBe(false);
    expect(
      SearchChatHistoryCallSchema.parse({ ...searchCall, params: { chatRef, query: ' e\u0301 '.trim().repeat(256) } })
        .params.query,
    ).toBe('é'.repeat(256));
  });
  it('accepts both chat types, including latest 73, without exposing file paths or page sizes', () => {
    expect(GetChatHistoryCallSchema.parse(historyCall)).toEqual(historyCall);
    expect(
      GetChatHistoryCallSchema.parse({ ...historyCall, params: { chatRef: voiceRef, selection: { kind: 'all' } } })
        .params.chatRef,
    ).toEqual(voiceRef);
    for (const params of [
      { ...historyCall.params, path: '/private/session.jsonl' },
      { ...historyCall.params, url: 'https://example.invalid/session' },
      { ...historyCall.params, cwd: '/project' },
      { ...historyCall.params, pageSize: 50 },
      { ...historyCall.params, selection: { kind: 'latest', count: 0 } },
      { ...historyCall.params, selection: { kind: 'latest', count: 10001 } },
      { ...historyCall.params, selection: { kind: 'latest', count: 1.5 } },
      { ...historyCall.params, selection: { kind: 'all', from: 'a' } },
      { ...historyCall.params, cursor: null },
      { ...historyCall.params, cursor: '😀'.repeat(1025) },
    ])
      expect(GetChatHistoryCallSchema.safeParse({ ...historyCall, params }).success).toBe(false);
  });

  it('normalizes offset time bounds while preserving open and empty half-open ranges', () => {
    expect(
      HistoryRangeSchema.parse({ kind: 'time', from: '2026-11-09T12:00:00+01:00', to: '2026-11-09T11:00:00Z' }),
    ).toEqual({
      kind: 'time',
      from: '2026-11-09T11:00:00.000Z',
      to: '2026-11-09T11:00:00.000Z',
    });
    expect(HistoryRangeSchema.parse({ kind: 'messages', from: 'same', to: 'same' })).toEqual({
      kind: 'messages',
      from: 'same',
      to: 'same',
    });
    expect(HistoryRangeSchema.safeParse({ kind: 'time', to: '2026-11-09T11:00:00Z' }).success).toBe(true);
    for (const range of [
      { kind: 'time' },
      { kind: 'messages' },
      { kind: 'time', from: '2026-11-09T12:00:00' },
      { kind: 'time', from: '2026-02-30T12:00:00Z' },
      { kind: 'time', from: '2026-11-09T12:00:00Z', to: '2026-11-09T11:00:00Z' },
      { kind: 'messages', from: '' },
      { kind: 'messages', from: 'a', path: 'b' },
    ])
      expect(HistoryRangeSchema.safeParse(range).success).toBe(false);
  });

  it('trims and NFC-normalizes literal query text, counts code points and defaults bounded context', () => {
    const parsed = SearchChatHistoryCallSchema.parse({ ...searchCall, params: { chatRef, query: '  E\u0301.*  ' } });
    expect(parsed.params).toEqual({ chatRef, query: 'É.*', before: 1, after: 1 });
    expect(
      SearchChatHistoryCallSchema.safeParse({
        ...searchCall,
        params: { chatRef, query: '😀'.repeat(512), before: 0, after: 5 },
      }).success,
    ).toBe(true);
    for (const params of [
      { chatRef, query: '   ' },
      { chatRef, query: '😀'.repeat(513) },
      { chatRef, query: 'x', before: -1 },
      { chatRef, query: 'x', after: 6 },
      { chatRef, query: 'x', before: null },
      { chatRef, query: 'x', regex: true },
      { chatRef, query: 'x', range: { kind: 'time' } },
    ])
      expect(SearchChatHistoryCallSchema.safeParse({ ...searchCall, params }).success).toBe(false);
  });

  it('does not round away sub-millisecond time boundaries', () => {
    expect(HistoryRangeSchema.parse({ kind: 'time', from: '2026-11-09T12:00:00.0001+01:00' })).toEqual({
      kind: 'time',
      from: '2026-11-09T11:00:00.0001Z',
    });
    expect(
      HistoryRangeSchema.safeParse({
        kind: 'time',
        from: '2026-11-09T11:00:00.0001Z',
        to: '2026-11-09T11:00:00Z',
      }).success,
    ).toBe(false);
    expect(
      HistoryRangeSchema.safeParse({
        kind: 'time',
        from: '2026-11-09T11:00:00.1Z',
        to: '2026-11-09T11:00:00.1001Z',
      }).success,
    ).toBe(true);
  });

  it('takes only a stored entry identity for tool reads', () => {
    const call = { v: 1, callId, op: 'getStoredToolOutput', params: { chatRef, entryId: 'bash-entry' } };
    expect(GetStoredToolOutputCallSchema.parse(call)).toEqual(call);
    for (const params of [
      { ...call.params, path: '/tmp/output' },
      { ...call.params, command: 'echo test' },
      { ...call.params, offset: 1 },
      { ...call.params, entryId: '' },
    ])
      expect(GetStoredToolOutputCallSchema.safeParse({ ...call, params }).success).toBe(false);
  });
});

describe('bounded history responses', () => {
  it('never carries session or revision context in any history failure', () => {
    for (const schema of [GetChatHistoryReplySchema, SearchChatHistoryReplySchema, GetStoredToolOutputReplySchema]) {
      const sessionFailure = {
        v: 1,
        callId,
        ok: false,
        error: {
          code: 'SESSION_CONFLICT',
          message: 'Changed',
          recovery: 'refreshSession',
          context: {
            kind: 'sessionConflict',
            current: {
              session: {
                voiceChatRef: { instanceId, voiceChatId: voiceRef.voiceChatId },
                sessionId: callId,
                generation: 1,
              },
              state: 'connected',
              statusRevision: 0,
            },
            takeover: { token: 'private-challenge', expiresAt: '2026-11-09T12:00:00Z' },
          },
        },
      };
      expect(schema.safeParse(sessionFailure).success).toBe(false);
      expect(
        schema.safeParse({
          ...sessionFailure,
          error: {
            code: 'REVISION_CONFLICT',
            message: 'Changed',
            recovery: 'none',
            context: { kind: 'revisionConflict', currentRevision: 2 },
          },
        }).success,
      ).toBe(false);
      expect(
        schema.safeParse({
          ...sessionFailure,
          error: { code: 'SESSION_CONFLICT', message: 'Changed', recovery: 'refreshSession' },
        }).success,
      ).toBe(true);
    }
  });

  it('bounds the whole standalone tool page, including its metadata', () => {
    const limit = 1024 * 1024;
    const overhead = new TextEncoder().encode(JSON.stringify({ ...toolPage, toolName: '' })).byteLength;
    expect(ToolOutputPageSchema.safeParse({ ...toolPage, toolName: 't'.repeat(limit - overhead) }).success).toBe(true);
    expect(ToolOutputPageSchema.safeParse({ ...toolPage, toolName: 't'.repeat(limit - overhead + 1) }).success).toBe(
      false,
    );
  });
  it('preserves projected IDs, visible-note roles, media placeholders and correlated handoffs', () => {
    const items = [
      item('assistant'),
      item('assistant:3'),
      { ...item('agent-note'), type: 'agent_report', role: 'user', agent: { id: 'agent-1', name: 'Worker' } },
      { ...item('media'), role: 'user', text: '', hasNonText: true },
      {
        ...item('handoff'),
        type: 'handoff',
        role: 'system',
        handoff: { requestId: callId, threadRef: { instanceId, threadId: 'work' }, status: 'unknown' },
      },
    ];
    expect(HistoryPageSchema.parse({ ...page, items }).items).toEqual(items);
    expect(HistoryPageSchema.safeParse({ ...page, items: [{ ...item('x'), hasNonText: false }] }).success).toBe(false);
    expect(HistoryPageSchema.safeParse({ ...page, items: [{ ...item('x'), reasoning: 'hidden' }] }).success).toBe(
      false,
    );
    expect(HistoryPageSchema.safeParse({ ...page, items: [item('x'), item('x')] }).success).toBe(false);
  });

  it('bounds pages and requires omitted cursors for empty results', () => {
    expect(
      HistoryPageSchema.safeParse({ ...page, items: Array.from({ length: 50 }, (_, i) => item(String(i))) }).success,
    ).toBe(true);
    expect(
      HistoryPageSchema.safeParse({ ...page, items: Array.from({ length: 51 }, (_, i) => item(String(i))) }).success,
    ).toBe(false);
    expect(HistoryPageSchema.parse({ ...page, items: [] })).toEqual({ ...page, items: [] });
    for (const nextCursor of [null, 'cursor'])
      expect(HistoryPageSchema.safeParse({ ...page, items: [], nextCursor }).success).toBe(false);
    expect(
      GetChatHistoryReplySchema.safeParse({
        v: 1,
        callId,
        ok: true,
        result: { ...page, items: [{ ...item('x'), text: '😀'.repeat(262144) }] },
      }).success,
    ).toBe(false);
  });

  it('deduplicates overlapping context through IDs while keeping every hit and reference on the page', () => {
    const search = {
      ...page,
      items: [item('a'), item('b'), item('c')],
      hits: [
        { id: 'b', beforeIds: ['a'], afterIds: ['c'] },
        { id: 'c', beforeIds: ['b'], afterIds: [] },
      ],
    };
    expect(SearchPageSchema.parse(search)).toEqual(search);
    for (const hits of [
      [{ id: 'missing', beforeIds: [], afterIds: [] }],
      [{ id: 'b', beforeIds: ['missing'], afterIds: ['c'] }],
      [{ id: 'b', beforeIds: ['b'], afterIds: ['c'] }],
      [{ id: 'b', beforeIds: ['c'], afterIds: ['a'] }],
      [search.hits[0], search.hits[0]],
    ])
      expect(SearchPageSchema.safeParse({ ...search, hits }).success).toBe(false);
    expect(SearchPageSchema.safeParse({ ...page, items: [], hits: [] }).success).toBe(true);
    expect(SearchPageSchema.safeParse({ ...page, hits: [] }).success).toBe(false);
    expect(SearchPageSchema.safeParse({ ...page, items: [], hits: [], nextCursor: 'cursor' }).success).toBe(false);
  });

  it('bounds UTF-8 tool text and cursor progress without confusing redacted length with stored offsets', () => {
    expect(ToolOutputPageSchema.parse(toolPage)).toEqual(toolPage);
    expect(ToolOutputPageSchema.safeParse({ ...toolPage, text: '😀'.repeat(8192), nextOffset: 8192 }).success).toBe(
      true,
    );
    expect(ToolOutputPageSchema.safeParse({ ...toolPage, text: '😀'.repeat(8192) + 'x' }).success).toBe(false);
    expect(
      ToolOutputPageSchema.safeParse({
        ...toolPage,
        text: '[secret]',
        nextOffset: 100,
        complete: false,
        nextCursor: 'cursor',
      }).success,
    ).toBe(true);
    expect(ToolOutputPageSchema.safeParse({ ...toolPage, text: '', nextOffset: 0 }).success).toBe(true);
    for (const value of [
      { ...toolPage, complete: false },
      { ...toolPage, nextCursor: 'cursor' },
      { ...toolPage, offset: 10, nextOffset: 9 },
      { ...toolPage, nextOffset: 0, complete: false, nextCursor: 'cursor' },
      { ...toolPage, nextOffset: Number.MAX_SAFE_INTEGER + 1 },
      { ...toolPage, text: null },
    ])
      expect(ToolOutputPageSchema.safeParse(value).success).toBe(false);
  });
});

it('reads untouched legacy handoffs and explicitly tagged v2 observations without reinterpreting either', () => {
  const legacy = { requestId: callId, threadRef: { instanceId, threadId: 'work' }, status: 'visible' };
  const row = { ...item('handoff'), type: 'handoff', role: 'system', handoff: legacy };
  expect(HistoryItemSchema.parse(row).handoff).toEqual(legacy);
  expect(HistoryHandoffV2Schema.safeParse(legacy).success).toBe(false);
  for (const status of ['unknown', 'queued', 'submitted', 'failed']) {
    const current = { ...legacy, version: 2, status };
    expect(HistoryHandoffV2Schema.parse(current)).toEqual(current);
    expect(HistoryItemSchema.parse({ ...row, handoff: current }).handoff).toEqual(current);
  }
  expect(HistoryHandoffV2Schema.safeParse({ ...legacy, version: 2 }).success).toBe(false);
  expect(HistoryItemSchema.safeParse({ ...row, handoff: { ...legacy, status: 'submitted' } }).success).toBe(false);
});
