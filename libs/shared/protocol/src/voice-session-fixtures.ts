const instanceId = '11111111-1111-4111-8111-111111111111';
const voiceChatRef = { instanceId, voiceChatId: '22222222-2222-4222-8222-222222222222' };
const callId = '33333333-3333-4333-8333-333333333333';
const eventId = '44444444-4444-4444-8444-444444444444';
const session = { voiceChatRef, sessionId: '55555555-5555-4555-8555-555555555555', generation: 2 };
const startId = '66666666-6666-4666-8666-666666666666';
const surfaceId = 'desktop-window';
const time = '2026-11-09T12:00:00.000Z';
const event = { v: 1, eventId, session, seq: 2 };
const call = { v: 1, callId };
const reply = { ...call, ok: true };
const input = { inputId: eventId, text: '  Preserve the accepted text.\n' };
const inputIdentity = { inputId: input.inputId, messageId: 'stored-message' };
const ending = { session, state: 'ending', statusRevision: 4 };
const connected = { ...ending, state: 'connected', statusRevision: 3 };
const takeoverConflict = {
  ...call,
  ok: false,
  error: {
    code: 'SESSION_CONFLICT',
    message: 'Confirm takeover.',
    recovery: 'refreshSession',
    context: {
      kind: 'sessionConflict',
      current: connected,
      takeover: { token: 'fixture-token', expiresAt: time },
    },
  },
};
const checkpointConflict = {
  ...call,
  ok: false,
  error: {
    code: 'REVISION_CONFLICT',
    message: 'Checkpoint changed.',
    recovery: 'none',
    context: { kind: 'revisionConflict', currentRevision: 1 },
  },
};
const checkpointBinding = { pluginId: 'example-plugin', fixedConfigHash: 'a'.repeat(64) };
const state = { includedMessageIds: ['stored-message'] };
const checkpointPosition = { formatVersion: 3, throughHistorySeq: 2 };
const checkpoint = { ...checkpointBinding, ...checkpointPosition, revision: 1, persistedAt: time, state };
const write = { ...checkpointPosition, writeId: eventId, expectedRevision: 0, state };
const end = { endId: eventId, reason: 'takeover' };
const finish = { endId: end.endId, finalStateRevision: 1, throughHistorySeq: 2, lastEventSeq: 8 };
const finished = { endId: end.endId, outcome: 'saved', persistedStateRevision: 1, persistedHistorySeq: 2 };
const bootstrap = {
  session,
  effectiveConfig: { profileId: 'fixture-profile', fixedConfig: {}, mutableConfig: {} },
  configRevision: 1,
  state: checkpoint,
  historyHeadSeq: 2,
  historySnapshot: { chatRef: { type: 'voice', ...voiceChatRef }, snapshotId: 'voice-head', items: [] },
};
const transcript = {
  utteranceId: startId,
  revision: 1,
  role: 'user',
  text: input.text,
  phase: 'final',
  inputId: input.inputId,
};
const workRead = {
  v: 2,
  kind: 'workRead',
  call: { ...call, op: 'findChats', params: { query: 'Build', type: 'work', scope: 'allProjects' } },
};
const workReadReply = {
  v: 2,
  kind: 'workReadReply',
  reply: { ...reply, result: { items: [{ instanceId, name: 'Laptop' }] } },
};
const microphoneFinal = {
  v: 2,
  kind: 'microphoneFinal',
  event: {
    ...event,
    type: 'transcriptUpdated',
    payload: { utteranceId: startId, revision: 1, role: 'user', text: input.text, phase: 'final' },
  },
};
const workEvent = {
  v: 2,
  kind: 'workEvent',
  context: [{ role: 'user', text: 'Tell me which environment the build needs.' }],
  event: {
    eventId,
    sequence: 1,
    accepted: false,
    presented: false,
    feedback: {
      status: 'inputNeeded',
      threadRef: { instanceId, threadId: 'work-origin' },
      title: 'Build',
      questions: [
        { number: 2, questionId: startId, pending: true, text: 'Which environment?', options: ['test', 'staging'] },
      ],
    },
  },
};

export const VOICE_SESSION_CONTRACT_FIXTURES = [
  {
    name: 'profile-work-event-presented',
    schema: 'VoiceProfileSidecarMessage',
    valid: true,
    input: { v: 2, kind: 'workEvents', callId: startId, request: { op: 'presented', eventId } },
    expected: { v: 2, kind: 'workEvents', callId: startId, request: { op: 'presented', eventId } },
  },
  {
    name: 'profile-microphone-final',
    schema: 'VoiceProfileSidecarMessage',
    valid: true,
    input: microphoneFinal,
    expected: microphoneFinal,
  },
  {
    name: 'profile-microphone-final-rejects-typed-echo',
    schema: 'VoiceProfileSidecarMessage',
    valid: false,
    input: { ...microphoneFinal, event: { ...microphoneFinal.event, payload: transcript } },
  },
  {
    name: 'profile-work-event',
    schema: 'VoiceProfileHostMessage',
    valid: true,
    input: workEvent,
    expected: workEvent,
  },
  {
    name: 'profile-work-event-rejects-unbounded-questions',
    schema: 'VoiceProfileHostMessage',
    valid: false,
    input: {
      ...workEvent,
      event: {
        ...workEvent.event,
        feedback: { ...workEvent.event.feedback, questions: Array(5).fill(workEvent.event.feedback.questions[0]) },
      },
    },
  },
  {
    name: 'profile-work-search',
    schema: 'VoiceProfileSidecarMessage',
    valid: true,
    input: workRead,
    expected: workRead,
  },
  {
    name: 'profile-work-search-rejects-voice-thread-scope',
    schema: 'VoiceProfileSidecarMessage',
    valid: false,
    input: { ...workRead, call: { ...workRead.call, params: { ...workRead.call.params, type: 'voice' } } },
  },
  {
    name: 'profile-work-read-rejects-select',
    schema: 'VoiceProfileSidecarMessage',
    valid: false,
    input: {
      ...workRead,
      call: { ...call, op: 'setCurrentChat', params: { threadRef: { instanceId, threadId: 'work' } } },
    },
  },
  {
    name: 'profile-work-read-reply',
    schema: 'VoiceProfileHostMessage',
    valid: true,
    input: workReadReply,
    expected: workReadReply,
  },
  {
    name: 'profile-work-read-reply-requires-correlation-id',
    schema: 'VoiceProfileHostMessage',
    valid: false,
    input: { ...workReadReply, reply: { ok: true, v: 1, result: workReadReply.reply.result } },
  },
  {
    name: 'profile-selected-work-history',
    schema: 'VoiceProfileSidecarMessage',
    valid: true,
    input: { ...call, v: 2, kind: 'readCurrentWorkHistory', count: 10 },
    expected: { ...call, v: 2, kind: 'readCurrentWorkHistory', count: 10 },
  },
  {
    name: 'profile-selected-work-history-rejects-model-target',
    schema: 'VoiceProfileSidecarMessage',
    valid: false,
    input: { ...call, v: 2, kind: 'readCurrentWorkHistory', count: 10, threadId: 'model-chosen' },
  },
  {
    name: 'profile-selected-work-history-page-limit',
    schema: 'VoiceProfileSidecarMessage',
    valid: false,
    input: { ...call, v: 2, kind: 'readCurrentWorkHistory', count: 51 },
  },
  {
    name: 'start-confirms-observed-takeover',
    schema: 'VoiceStartSessionCall',
    valid: true,
    input: {
      ...call,
      op: 'startSession',
      params: { voiceChatRef, surfaceId, startId, takeover: { token: 'fixture-token' } },
    },
    expected: {
      ...call,
      op: 'startSession',
      params: { voiceChatRef, surfaceId, startId, takeover: { token: 'fixture-token' } },
    },
  },
  {
    name: 'takeover-binding-pins-exact-status-revision',
    schema: 'VoiceTakeoverBinding',
    valid: true,
    input: { session, statusRevision: 3, surfaceId, startId, expiresAt: time },
    expected: { session, statusRevision: 3, surfaceId, startId, expiresAt: time },
  },
  {
    name: 'takeover-binding-requires-requesting-surface',
    schema: 'VoiceTakeoverBinding',
    valid: false,
    input: { session, statusRevision: 3, startId, expiresAt: time },
  },
  {
    name: 'start-conflict-carries-observed-current-and-challenge',
    schema: 'VoiceStartSessionReply',
    valid: true,
    input: takeoverConflict,
    expected: takeoverConflict,
  },
  {
    name: 'start-conflict-requires-observed-current',
    schema: 'VoiceStartSessionReply',
    valid: false,
    input: {
      ...takeoverConflict,
      error: {
        ...takeoverConflict.error,
        context: { kind: 'sessionConflict', takeover: takeoverConflict.error.context.takeover },
      },
    },
  },
  {
    name: 'checkpoint-reply-rejects-takeover-challenge',
    schema: 'VoiceSavePluginStateReply',
    valid: false,
    input: takeoverConflict,
  },
  {
    name: 'submit-text-reply-rejects-takeover-challenge',
    schema: 'VoiceSubmitTextReply',
    valid: false,
    input: takeoverConflict,
  },
  {
    name: 'end-session-reply-rejects-takeover-challenge',
    schema: 'VoiceEndSessionReply',
    valid: false,
    input: takeoverConflict,
  },
  {
    name: 'finish-reply-rejects-takeover-challenge',
    schema: 'VoiceFinishSessionReply',
    valid: false,
    input: takeoverConflict,
  },
  {
    name: 'checkpoint-reply-carries-current-revision-on-conflict',
    schema: 'VoiceSavePluginStateReply',
    valid: true,
    input: checkpointConflict,
    expected: checkpointConflict,
  },
  {
    name: 'end-session-reply-rejects-checkpoint-conflict',
    schema: 'VoiceEndSessionReply',
    valid: false,
    input: checkpointConflict,
  },
  {
    name: 'takeover-reservation-returns-outgoing-owner',
    schema: 'VoiceStartSessionReply',
    valid: true,
    input: { ...reply, result: { kind: 'reserved', startId, status: ending } },
    expected: { ...reply, result: { kind: 'reserved', startId, status: ending } },
  },
  {
    name: 'takeover-reservation-is-not-connected',
    schema: 'VoiceStartSessionReply',
    valid: false,
    input: { ...reply, result: { kind: 'reserved', startId, status: connected } },
  },
  {
    name: 'submit-text-keeps-exact-content',
    schema: 'VoiceSubmitTextCall',
    valid: true,
    input: { ...call, op: 'submitText', params: input },
    expected: { ...call, op: 'submitText', params: input },
  },
  {
    name: 'submit-text-rejects-blank-content',
    schema: 'VoiceSubmitTextCall',
    valid: false,
    input: { ...call, op: 'submitText', params: { ...input, text: ' \u00a0\t\n' } },
  },
  {
    name: 'submit-text-cannot-override-bound-session',
    schema: 'VoiceSubmitTextCall',
    valid: false,
    input: { ...call, op: 'submitText', params: { ...input, session } },
  },
  {
    name: 'input-application-unknown-with-stored-message',
    schema: 'VoiceSubmitTextReply',
    valid: true,
    input: { ...reply, result: { ...inputIdentity, historySeq: 2, inputStatus: 'unknown' } },
    expected: { ...reply, result: { ...inputIdentity, historySeq: 2, inputStatus: 'unknown' } },
  },
  {
    name: 'plugin-echo-correlates-user-input',
    schema: 'VoicePluginSessionEvent',
    valid: true,
    input: { ...event, type: 'transcriptUpdated', payload: transcript },
    expected: { ...event, type: 'transcriptUpdated', payload: transcript },
  },
  {
    name: 'assistant-transcript-cannot-claim-input-echo',
    schema: 'VoicePluginSessionEvent',
    valid: false,
    input: { ...event, type: 'transcriptUpdated', payload: { ...transcript, role: 'assistant' } },
  },
  {
    name: 'transcript-event-sequence-is-positive',
    schema: 'VoicePluginSessionEvent',
    valid: false,
    input: { ...event, seq: 0, type: 'transcriptUpdated', payload: transcript },
  },
  {
    name: 'plugin-cannot-emit-host-session-status',
    schema: 'VoicePluginSessionEvent',
    valid: false,
    input: { ...event, type: 'sessionStatus', payload: { state: 'connected', statusRevision: 3 } },
  },
  {
    name: 'host-forwards-exact-text-after-storing-it',
    schema: 'VoiceHostSessionEvent',
    valid: true,
    input: { ...event, type: 'textAccepted', payload: { ...input, ...inputIdentity, historySeq: 2 } },
    expected: { ...event, type: 'textAccepted', payload: { ...input, ...inputIdentity, historySeq: 2 } },
  },
  {
    name: 'host-status-excludes-audio-grants',
    schema: 'VoiceHostSessionEvent',
    valid: false,
    input: {
      ...event,
      type: 'sessionStatus',
      payload: { state: 'connected', statusRevision: 3, audioGrant: 'private' },
    },
  },
  {
    name: 'heartbeat-does-not-carry-activity-or-status',
    schema: 'VoiceSessionHeartbeatEvent',
    valid: false,
    input: { ...event, type: 'heartbeat', payload: { lastActivityAt: time } },
  },
  {
    name: 'checkpoint-write-uses-expected-revision-and-format-version',
    schema: 'VoiceSavePluginStateCall',
    valid: true,
    input: { ...call, op: 'savePluginState', params: write },
    expected: { ...call, op: 'savePluginState', params: write },
  },
  {
    name: 'checkpoint-state-must-be-a-json-object',
    schema: 'VoiceSavePluginStateCall',
    valid: false,
    input: { ...call, op: 'savePluginState', params: { ...write, state: [] } },
  },
  {
    name: 'checkpoint-state-rejects-reserved-json-keys',
    schema: 'VoiceCheckpoint',
    valid: false,
    input: { ...checkpoint, state: JSON.parse('{"nested":{"__proto__":42}}') },
  },
  {
    name: 'empty-revision-is-not-a-committed-checkpoint',
    schema: 'VoiceCheckpoint',
    valid: false,
    input: { ...checkpoint, revision: 0 },
  },
  {
    name: 'checkpoint-receipt-reflects-commit',
    schema: 'VoiceSavePluginStateReply',
    valid: true,
    input: { ...reply, result: { writeId: eventId, revision: 1, throughHistorySeq: 2, persistedAt: time } },
    expected: { ...reply, result: { writeId: eventId, revision: 1, throughHistorySeq: 2, persistedAt: time } },
  },
  {
    name: 'ending-reply-carries-original-deadline',
    schema: 'VoiceEndSessionReply',
    valid: true,
    input: { ...reply, result: { endId: end.endId, status: ending, endingDeadline: time } },
    expected: { ...reply, result: { endId: end.endId, status: ending, endingDeadline: time } },
  },
  {
    name: 'finish-claims-last-processed-event',
    schema: 'VoiceFinishSessionCall',
    valid: true,
    input: { ...call, op: 'finishSession', params: finish },
    expected: { ...call, op: 'finishSession', params: finish },
  },
  {
    name: 'timed-out-finish-reports-only-confirmed-storage',
    schema: 'VoiceFinishSessionReply',
    valid: true,
    input: { ...reply, result: { ...finished, outcome: 'timedOut' } },
    expected: { ...reply, result: { ...finished, outcome: 'timedOut' } },
  },
  {
    name: 'finish-outcome-rejects-unconfirmed-claim',
    schema: 'VoiceFinishSessionReply',
    valid: false,
    input: { ...reply, result: { ...finished, outcome: 'partial' } },
  },
  {
    name: 'session-owned-bootstrap',
    schema: 'VoiceSessionBootstrap',
    valid: true,
    input: bootstrap,
    expected: bootstrap,
  },
  {
    name: 'bootstrap-checkpoint-cannot-exceed-history-head',
    schema: 'VoiceSessionBootstrap',
    valid: false,
    input: { ...bootstrap, historyHeadSeq: 1 },
  },
  {
    name: 'bootstrap-cannot-use-work-chat-history',
    schema: 'VoiceSessionBootstrap',
    valid: false,
    input: {
      ...bootstrap,
      historySnapshot: { ...bootstrap.historySnapshot, chatRef: { type: 'work', instanceId, threadId: 'work' } },
    },
  },
  {
    name: 'ending-guard-checkpoint-names-server-admitted-write',
    schema: 'VoiceSessionWriteGuardRequest',
    valid: true,
    input: { category: 'checkpoint', session, ...checkpointBinding, writeId: eventId },
    expected: { category: 'checkpoint', session, ...checkpointBinding, writeId: eventId },
  },
  {
    name: 'guard-cannot-trust-a-caller-admission-flag',
    schema: 'VoiceSessionWriteGuardRequest',
    valid: false,
    input: { category: 'checkpoint', session, ...checkpointBinding, alreadyAdmitted: true },
  },
  {
    name: 'guard-cannot-allow-new-input-during-ending',
    schema: 'VoiceSessionWriteGuardResult',
    valid: false,
    input: { allowed: true, category: 'newInput', state: 'ending', endingDeadline: time },
  },
  {
    name: 'ending-guard-result-carries-deadline',
    schema: 'VoiceSessionWriteGuardResult',
    valid: true,
    input: { allowed: true, category: 'finish', state: 'ending', endingDeadline: time },
    expected: { allowed: true, category: 'finish', state: 'ending', endingDeadline: time },
  },
  {
    name: 'starting-timing-requires-deadline',
    schema: 'VoiceSessionTiming',
    valid: false,
    input: { state: 'starting', leaseUntil: time },
  },
  {
    name: 'ending-timing-pins-replacement-start',
    schema: 'VoiceSessionTiming',
    valid: true,
    input: { state: 'ending', endId: end.endId, endingDeadline: time, replacementStartId: startId },
    expected: { state: 'ending', endId: end.endId, endingDeadline: time, replacementStartId: startId },
  },
  {
    name: 'audio-frame-time-is-not-conversation-activity',
    schema: 'VoiceSessionActivity',
    valid: false,
    input: { audioHealth: { state: 'healthy', lastFrameAt: time }, control: {}, conversation: { lastFrameAt: time } },
  },
] as const;
