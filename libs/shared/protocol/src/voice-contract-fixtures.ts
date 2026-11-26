import { VOICE_AUDIO_CONTRACT_FIXTURES } from './voice-audio-fixtures';
import { VOICE_PLUGIN_CONTRACT_FIXTURES } from './voice-plugin-fixtures';
import { VOICE_ROUTING_CONTRACT_FIXTURES } from './voice-routing-fixtures';
import { VOICE_SESSION_CONTRACT_FIXTURES } from './voice-session-fixtures';
import { WORK_DELIVERY_CONTRACT_FIXTURES } from './work-delivery-fixtures';

const instanceId = '11111111-1111-4111-8111-111111111111';
const callId = '33333333-3333-4333-8333-333333333333';
const work = { type: 'work', instanceId, threadId: 'imported-thread' };
const voiceChatRef = { instanceId, voiceChatId: '22222222-2222-4222-8222-222222222222' };
const session = { voiceChatRef, sessionId: callId, generation: 1 };
const historyCall = {
  v: 1,
  callId,
  op: 'getChatHistory',
  params: { chatRef: work, selection: { kind: 'latest', count: 73 } },
};
const emptyPage = { chatRef: work, snapshotId: 'snapshot-1', items: [] };
const searchCall = { v: 1, callId, op: 'searchChatHistory', params: { chatRef: work, query: '  E\u0301.*  ' } };
const toolPage = {
  chatRef: work,
  snapshotId: 'snapshot-1',
  entryId: 'saved-output',
  toolName: 'bash',
  isError: false,
  storedTruncated: true,
  text: '[secret]',
  offset: 0,
  nextOffset: 100,
  complete: false,
  nextCursor: 'opaque-next-page',
};

/** Cross-language conformance vectors include normalization and rules JSON Schema alone cannot express. */
export const VOICE_CONTRACT_FIXTURES = [
  {
    name: 'legacy-handoff-visible-read',
    schema: 'HistoryItem',
    valid: true,
    input: {
      id: 'old',
      sourceEntryId: 'old',
      type: 'handoff',
      role: 'system',
      text: 'Historical handoff',
      handoff: { requestId: callId, threadRef: { instanceId, threadId: 'work' }, status: 'visible' },
    },
    expected: {
      id: 'old',
      sourceEntryId: 'old',
      type: 'handoff',
      role: 'system',
      text: 'Historical handoff',
      handoff: { requestId: callId, threadRef: { instanceId, threadId: 'work' }, status: 'visible' },
    },
  },
  {
    name: 'v2-handoff-submitted-read',
    schema: 'HistoryItem',
    valid: true,
    input: {
      id: 'new',
      sourceEntryId: 'new',
      type: 'handoff',
      role: 'system',
      text: 'Ordinary handoff',
      handoff: { version: 2, requestId: callId, threadRef: { instanceId, threadId: 'work' }, status: 'submitted' },
    },
    expected: {
      id: 'new',
      sourceEntryId: 'new',
      type: 'handoff',
      role: 'system',
      text: 'Ordinary handoff',
      handoff: { version: 2, requestId: callId, threadRef: { instanceId, threadId: 'work' }, status: 'submitted' },
    },
  },
  {
    name: 'v2-handoff-rejects-visible',
    schema: 'HistoryItem',
    valid: false,
    input: {
      id: 'new',
      sourceEntryId: 'new',
      type: 'handoff',
      role: 'system',
      text: 'Ordinary handoff',
      handoff: { version: 2, requestId: callId, threadRef: { instanceId, threadId: 'work' }, status: 'visible' },
    },
  },

  {
    name: 'utc-output-rejects-offset',
    schema: 'VoiceDateTimeOutput',
    valid: false,
    input: '2026-11-09T12:00:00+01:00',
  },
  {
    name: 'utc-output-preserves-precision',
    schema: 'VoiceDateTimeOutput',
    valid: true,
    input: '2026-11-09T11:00:00.0001Z',
    expected: '2026-11-09T11:00:00.0001Z',
  },
  {
    name: 'trimmed-query-limit-precedes-nfc',
    schema: 'SearchHistoryParams',
    valid: false,
    input: { chatRef: work, query: 'e\u0301'.repeat(512) },
  },
  {
    name: 'history-failure-has-no-session-context',
    schema: 'GetChatHistoryReply',
    valid: false,
    input: {
      v: 1,
      callId,
      ok: false,
      error: {
        code: 'SESSION_CONFLICT',
        message: 'Changed',
        recovery: 'refreshSession',
        context: {
          kind: 'sessionConflict',
          current: { session, state: 'connected', statusRevision: 0 },
          takeover: { token: 'private-challenge', expiresAt: '2026-11-09T12:00:00Z' },
        },
      },
    },
  },
  { name: 'work-reference', schema: 'ChatRef', valid: true, input: work, expected: work },
  {
    name: 'voice-reference',
    schema: 'ChatRef',
    valid: true,
    input: { type: 'voice', ...voiceChatRef },
    expected: { type: 'voice', ...voiceChatRef },
  },
  { name: 'no-history-cwd', schema: 'ChatRef', valid: false, input: { ...work, cwd: '/private' } },
  {
    name: 'id-utf8-boundary',
    schema: 'ChatRef',
    valid: true,
    input: { ...work, threadId: '😀'.repeat(64) },
    expected: { ...work, threadId: '😀'.repeat(64) },
  },
  { name: 'id-utf8-overflow', schema: 'ChatRef', valid: false, input: { ...work, threadId: '😀'.repeat(64) + 'a' } },
  { name: 'no-lone-surrogate', schema: 'ChatRef', valid: false, input: { ...work, threadId: '\ud800' } },
  { name: 'session-generation', schema: 'SessionRef', valid: true, input: session, expected: session },
  { name: 'no-zero-generation', schema: 'SessionRef', valid: false, input: { ...session, generation: 0 } },
  {
    name: 'history-error-recovery',
    schema: 'VoiceApiError',
    valid: true,
    input: { code: 'HISTORY_CHANGED', message: 'The history changed.', recovery: 'restartHistory' },
    expected: { code: 'HISTORY_CHANGED', message: 'The history changed.', recovery: 'restartHistory' },
  },
  {
    name: 'history-error-has-no-internal-context',
    schema: 'VoiceApiError',
    valid: false,
    input: {
      code: 'HISTORY_CHANGED',
      message: 'Changed',
      recovery: 'restartHistory',
      context: { path: '/private/session' },
    },
  },
  {
    name: 'revision-conflict-context',
    schema: 'VoiceApiError',
    valid: true,
    input: {
      code: 'REVISION_CONFLICT',
      message: 'Changed',
      recovery: 'none',
      context: { kind: 'revisionConflict', currentRevision: 2 },
    },
    expected: {
      code: 'REVISION_CONFLICT',
      message: 'Changed',
      recovery: 'none',
      context: { kind: 'revisionConflict', currentRevision: 2 },
    },
  },
  {
    name: 'latest-is-total-not-page-size',
    schema: 'GetChatHistoryCall',
    valid: true,
    input: historyCall,
    expected: historyCall,
  },
  { name: 'unknown-version', schema: 'GetChatHistoryCall', valid: false, input: { ...historyCall, v: 2 } },
  {
    name: 'no-free-page-size',
    schema: 'GetChatHistoryCall',
    valid: false,
    input: { ...historyCall, params: { ...historyCall.params, pageSize: 50 } },
  },
  {
    name: 'no-tool-path',
    schema: 'GetStoredToolOutputCall',
    valid: false,
    input: {
      v: 1,
      callId,
      op: 'getStoredToolOutput',
      params: { chatRef: work, entryId: 'saved-output', path: '/private/output' },
    },
  },
  {
    name: 'time-offset-normalization-and-empty-range',
    schema: 'HistoryRange',
    valid: true,
    input: { kind: 'time', from: '2026-11-09T12:00:00+01:00', to: '2026-11-09T11:00:00Z' },
    expected: { kind: 'time', from: '2026-11-09T11:00:00.000Z', to: '2026-11-09T11:00:00.000Z' },
  },
  {
    name: 'reversed-time-range',
    schema: 'HistoryRange',
    valid: false,
    input: { kind: 'time', from: '2026-11-09T12:00:00Z', to: '2026-11-09T11:00:00Z' },
  },
  {
    name: 'sub-millisecond-bound-preserved',
    schema: 'HistoryRange',
    valid: true,
    input: { kind: 'time', from: '2026-11-09T12:00:00.0001+01:00' },
    expected: { kind: 'time', from: '2026-11-09T11:00:00.0001Z' },
  },
  {
    name: 'reversed-sub-millisecond-range',
    schema: 'HistoryRange',
    valid: false,
    input: { kind: 'time', from: '2026-11-09T11:00:00.0001Z', to: '2026-11-09T11:00:00Z' },
  },
  { name: 'no-local-time', schema: 'HistoryRange', valid: false, input: { kind: 'time', from: '2026-11-09T12:00:00' } },
  { name: 'at-least-one-bound', schema: 'HistoryRange', valid: false, input: { kind: 'messages' } },
  {
    name: 'query-nfc-trim-and-context-defaults',
    schema: 'SearchChatHistoryCall',
    valid: true,
    input: searchCall,
    expected: { ...searchCall, params: { chatRef: work, query: 'É.*', before: 1, after: 1 } },
  },
  {
    name: 'query-code-point-boundary',
    schema: 'SearchHistoryParams',
    valid: true,
    input: { chatRef: work, query: '😀'.repeat(512), before: 0, after: 5 },
    expected: { chatRef: work, query: '😀'.repeat(512), before: 0, after: 5 },
  },
  {
    name: 'query-code-point-overflow',
    schema: 'SearchHistoryParams',
    valid: false,
    input: { chatRef: work, query: '😀'.repeat(513) },
  },
  {
    name: 'no-empty-normalized-query',
    schema: 'SearchHistoryParams',
    valid: false,
    input: { chatRef: work, query: ' \t ' },
  },
  { name: 'empty-page-omits-cursor', schema: 'HistoryPage', valid: true, input: emptyPage, expected: emptyPage },
  { name: 'no-null-cursor', schema: 'HistoryPage', valid: false, input: { ...emptyPage, nextCursor: null } },
  {
    name: 'empty-search',
    schema: 'SearchPage',
    valid: true,
    input: { ...emptyPage, hits: [] },
    expected: { ...emptyPage, hits: [] },
  },
  {
    name: 'hit-must-be-in-page',
    schema: 'SearchPage',
    valid: false,
    input: { ...emptyPage, hits: [{ id: 'absent', beforeIds: [], afterIds: [] }] },
  },
  {
    name: 'stored-offset-survives-redaction',
    schema: 'ToolOutputPage',
    valid: true,
    input: toolPage,
    expected: toolPage,
  },
  { name: 'no-complete-page-cursor', schema: 'ToolOutputPage', valid: false, input: { ...toolPage, complete: true } },
  {
    name: 'empty-stored-output-is-success',
    schema: 'ToolOutputPage',
    valid: true,
    input: { ...toolPage, text: '', nextOffset: 0, complete: true, nextCursor: undefined },
    expected: { ...toolPage, text: '', nextOffset: 0, complete: true, nextCursor: undefined },
  },
  {
    name: 'outer-problem-is-not-an-inner-reply',
    schema: 'GetChatHistoryReply',
    valid: false,
    input: { statusCode: 401, message: 'Unauthorized' },
  },
  ...VOICE_PLUGIN_CONTRACT_FIXTURES,
  ...VOICE_SESSION_CONTRACT_FIXTURES,
  ...WORK_DELIVERY_CONTRACT_FIXTURES,
  ...VOICE_AUDIO_CONTRACT_FIXTURES,
  ...VOICE_ROUTING_CONTRACT_FIXTURES,
] as const;
