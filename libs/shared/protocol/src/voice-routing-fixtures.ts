const local = '11111111-1111-4111-8111-111111111111';
const remote = '22222222-2222-4222-8222-222222222222';
const callId = '33333333-3333-4333-8333-333333333333';
const requestId = '44444444-4444-4444-8444-444444444444';
const voiceId = '55555555-5555-4555-8555-555555555555';
const voiceBId = '66666666-6666-4666-8666-666666666666';
const voiceChatRef = { instanceId: local, voiceChatId: voiceId };
const voiceB = { ...voiceChatRef, voiceChatId: voiceBId };
const localProject = { instanceId: local, cwd: 'C:\\projects\\voice' };
const remoteProject = { instanceId: remote, cwd: '/srv/work' };
const localWork = { instanceId: local, threadId: 'local-work' };
const remoteWork = { instanceId: remote, threadId: 'remote-work' };
const workChatRef = { type: 'work', ...remoteWork };
const instance = { instanceId: remote, name: 'Linux Server 1' };
const voiceStatus = { type: 'voice', state: 'inactive' };
const workStatus = { type: 'work', activity: 'idle', runActive: false, queuedCount: 0 };
const workChat = {
  chatRef: workChatRef,
  projectRef: remoteProject,
  instanceName: instance.name,
  projectName: 'Infrastructure',
  title: 'Rack systems',
  status: workStatus,
};
const model = { provider: 'configured-provider', id: 'work-model' };
const create = { projectRef: remoteProject, requestId };
const oldAt = '2026-11-01T00:00:00.000Z';
const now = '2026-11-09T00:00:00.000Z';
const readAction = { kind: 'read', at: oldAt };
const assignment = { chat: workChat, isCurrent: false, use: 'read', lastSuccessfulAction: readAction };
const handoff = { requestId, text: '  Keep the original authorized text.\n', at: oldAt };
const delegatedAssignment = {
  ...assignment,
  use: 'delegated',
  lastSuccessfulAction: { kind: 'handoff', at: oldAt },
  lastHandoff: handoff,
};

const call = (op: string, params: unknown) => ({ v: 1, callId, op, params });
const reply = (result: unknown) => ({ v: 1, callId, ok: true, result });
const accept = (name: string, schema: string, input: unknown, expected = input) => ({
  name,
  schema,
  valid: true,
  input,
  expected,
});
const reject = (name: string, schema: string, input: unknown) => ({ name, schema, valid: false, input });

export const VOICE_ROUTING_CONTRACT_FIXTURES = [
  accept('routing-list-instances', 'ListInstancesCall', call('listInstances', {})),
  accept('routing-instances-page', 'ListInstancesReply', reply({ items: [instance], nextCursor: 'opaque-page' })),
  reject(
    'routing-invalid-instance-name',
    'ListInstancesReply',
    reply({ items: [{ ...instance, name: 'Linux\u202eServer' }] }),
  ),
  reject(
    'routing-noncanonical-instance-name-feff',
    'ListInstancesReply',
    reply({ items: [{ ...instance, name: '\ufeffLinux' }] }),
  ),
  reject(
    'routing-instance-name-nel-control',
    'ListInstancesReply',
    reply({ items: [{ ...instance, name: '\u0085Linux' }] }),
  ),
  reject(
    'routing-instance-name-tab-control',
    'ListInstancesReply',
    reply({ items: [{ ...instance, name: 'Linux\tServer' }] }),
  ),
  accept(
    'routing-instance-name-80-astral-code-points',
    'ListInstancesReply',
    reply({ items: [{ ...instance, name: '😀'.repeat(80) }] }),
  ),
  reject(
    'routing-instance-name-over-80-code-points',
    'ListInstancesReply',
    reply({ items: [{ ...instance, name: '😀'.repeat(81) }] }),
  ),
  reject(
    'routing-instance-name-lone-surrogate',
    'ListInstancesReply',
    reply({ items: [{ ...instance, name: '\ud800' }] }),
  ),
  accept(
    'routing-instance-name-preserves-non-nfc',
    'ListInstancesReply',
    reply({ items: [{ ...instance, name: 'E\u0301' }] }),
  ),
  accept(
    'routing-find-instances-normalized',
    'FindInstancesCall',
    call('findInstances', { query: '  E\u0301.*  ' }),
    call('findInstances', { query: 'É.*' }),
  ),
  reject('routing-find-instances-blank', 'FindInstancesCall', call('findInstances', { query: ' \t ' })),
  accept('routing-find-instances-reply', 'FindInstancesReply', reply({ items: [instance] })),
  accept('routing-find-projects', 'FindProjectsCall', call('findProjects', { instanceId: remote })),
  accept(
    'routing-find-projects-reply',
    'FindProjectsReply',
    reply({ items: [{ projectRef: remoteProject, instanceName: instance.name, name: 'Infrastructure' }] }),
  ),
  accept(
    'routing-find-chats-default-project',
    'FindChatsCall',
    call('findChats', {}),
    call('findChats', { scope: 'project' }),
  ),
  accept(
    'routing-find-chats-all-projects',
    'FindChatsCall',
    call('findChats', { instanceId: remote, scope: 'allProjects', type: 'work' }),
  ),
  accept(
    'routing-find-chats-explicit-owned-path',
    'FindChatsCall',
    call('findChats', { instanceId: local, projectRef: localProject }),
    call('findChats', { instanceId: local, projectRef: localProject, scope: 'project' }),
  ),
  reject(
    'routing-find-chats-conflicting-instance',
    'FindChatsCall',
    call('findChats', { instanceId: local, projectRef: remoteProject }),
  ),
  reject(
    'routing-find-chats-conflicting-scope',
    'FindChatsCall',
    call('findChats', { projectRef: remoteProject, scope: 'allProjects' }),
  ),
  reject('routing-find-chats-free-page-size', 'FindChatsCall', call('findChats', { pageSize: 50 })),
  reject('routing-find-chats-invalid-unicode', 'FindChatsCall', call('findChats', { query: '\ud800' })),
  reject('routing-find-chats-oversize-query', 'FindChatsCall', call('findChats', { query: '😀'.repeat(513) })),
  reject('routing-find-chats-invalid-cursor-bytes', 'FindChatsCall', call('findChats', { cursor: '€'.repeat(1400) })),
  reject('routing-find-chats-forged-surface', 'FindChatsCall', call('findChats', { surfaceId: 'forged' })),
  reject('routing-find-chats-wrong-version', 'FindChatsCall', { ...call('findChats', {}), v: 2 }),
  accept('routing-find-chats-result', 'FindChatsReply', reply({ items: [workChat] })),
  reject(
    'routing-find-chats-owner-mismatch',
    'FindChatsReply',
    reply({ items: [{ ...workChat, projectRef: localProject }] }),
  ),
  reject(
    'routing-find-chats-oversize-page',
    'FindChatsReply',
    reply({
      items: Array.from({ length: 51 }, (_, n) => ({
        ...workChat,
        chatRef: { ...workChatRef, threadId: `work-${n}` },
      })),
    }),
  ),
  reject('routing-find-chats-empty-with-cursor', 'FindChatsReply', reply({ items: [], nextCursor: 'opaque-page' })),
  reject('routing-find-chats-null-cursor', 'FindChatsReply', reply({ items: [workChat], nextCursor: null })),
  reject('routing-find-chats-bad-reply-correlation-id', 'FindChatsReply', {
    ...reply({ items: [] }),
    callId: 'not-a-uuid',
  }),
  accept(
    'routing-list-assignments',
    'ListWorkingChatsCall',
    call('listWorkingChats', { filter: 'inactive', sourceVoiceChatRef: voiceChatRef }),
  ),
  accept('routing-assignment-after-successful-read', 'ListWorkingChatsReply', reply({ items: [assignment] })),
  accept('routing-assignment-after-handoff', 'VoiceWorkAssignment', delegatedAssignment),
  reject('routing-assignment-read-cannot-claim-handoff', 'VoiceWorkAssignment', {
    ...assignment,
    lastHandoff: handoff,
  }),
  reject('routing-assignment-handoff-after-last-action', 'VoiceWorkAssignment', {
    ...assignment,
    use: 'delegated',
    lastHandoff: { ...handoff, at: now },
  }),
  accept('routing-select-work-target', 'SetCurrentChatCall', call('setCurrentChat', { threadRef: remoteWork })),
  reject('routing-select-voice-is-invalid', 'SetCurrentChatCall', call('setCurrentChat', { threadRef: voiceChatRef })),
  accept('routing-select-confirmed-target', 'SetCurrentChatReply', reply({ threadRef: remoteWork })),
  accept(
    'routing-lookup-voice-status',
    'GetChatStatusCall',
    call('getChatStatus', { chatRef: { type: 'voice', ...voiceChatRef } }),
  ),
  accept(
    'routing-saved-voice-status',
    'GetChatStatusReply',
    reply({ chatRef: { type: 'voice', ...voiceChatRef }, status: voiceStatus }),
  ),
  reject('routing-status-kind-mismatch', 'GetChatStatusReply', reply({ chatRef: workChatRef, status: voiceStatus })),
  reject('routing-idle-cannot-have-active-run', 'VoiceWorkChatStatus', { ...workStatus, runActive: true }),
  accept('routing-waiting-without-run', 'VoiceWorkChatStatus', { ...workStatus, activity: 'waiting' }),
  accept('routing-waiting-with-run', 'VoiceWorkChatStatus', { ...workStatus, activity: 'waiting', runActive: true }),
  accept('routing-unavailable-typed-reply', 'GetChatStatusReply', {
    v: 1,
    callId,
    ok: false,
    error: { code: 'INSTANCE_UNAVAILABLE', message: 'Instance unavailable.', recovery: 'retryRead' },
  }),
  accept('routing-list-work-models', 'ListWorkModelsCall', call('listWorkModels', { projectRef: remoteProject })),
  accept(
    'routing-work-model-levels',
    'ListWorkModelsReply',
    reply({ projectRef: remoteProject, models: [{ model, name: 'Work model', thinkingLevels: ['off', 'high'] }] }),
  ),
  accept('routing-create-normal-defaults', 'CreateWorkChatCall', call('createWorkChat', create)),
  reject('routing-create-requires-resolved-project', 'CreateWorkChatCall', call('createWorkChat', { requestId })),
  accept(
    'routing-create-title-padded-canonical-limit',
    'CreateWorkChatCall',
    call('createWorkChat', { ...create, title: ` ${'A'.repeat(200)} ` }),
    call('createWorkChat', { ...create, title: 'A'.repeat(200) }),
  ),
  accept(
    'routing-create-title-200-astral-code-points',
    'CreateWorkChatCall',
    call('createWorkChat', { ...create, title: '😀'.repeat(200) }),
  ),
  reject(
    'routing-create-title-over-200-code-points',
    'CreateWorkChatCall',
    call('createWorkChat', { ...create, title: ` ${'😀'.repeat(201)} ` }),
  ),
  reject('routing-create-title-blank', 'CreateWorkChatCall', call('createWorkChat', { ...create, title: ' \t ' })),
  reject(
    'routing-create-title-lone-surrogate',
    'CreateWorkChatCall',
    call('createWorkChat', { ...create, title: 'a\ud800' }),
  ),
  accept(
    'routing-create-title-normalized',
    'CreateWorkChatCall',
    call('createWorkChat', { ...create, title: '  Rack systems  ', model, thinkingLevel: 'high' }),
    call('createWorkChat', { ...create, title: 'Rack systems', model, thinkingLevel: 'high' }),
  ),
  reject(
    'routing-create-invalid-request-id',
    'CreateWorkChatCall',
    call('createWorkChat', { ...create, requestId: 'not-a-uuid' }),
  ),
  reject(
    'routing-create-model-credentials',
    'CreateWorkChatCall',
    call('createWorkChat', { ...create, model: { ...model, key: 'forged' } }),
  ),
  accept('routing-create-result-thread-ref', 'CreateWorkChatReply', reply({ threadRef: remoteWork })),
  accept('routing-open-workbench-ref-only', 'OpenWorkbenchRequest', remoteWork),
  reject('routing-open-workbench-no-url', 'OpenWorkbenchRequest', { ...remoteWork, url: 'https://example.test/' }),
  reject('routing-open-workbench-no-token', 'OpenWorkbenchRequest', { ...remoteWork, token: 'forged' }),
] as const;

export const VOICE_ROUTING_HANDOFF_TEXT_FIXTURES = [
  { name: 'handoff-text-rejects-feff-only', unit: '\ufeff', repeatCount: 1, expected: 'reject' },
  { name: 'handoff-text-preserves-nel-only', unit: '\u0085', repeatCount: 1, expected: 'acceptUnchanged' },
  { name: 'handoff-text-preserves-whitespace', unit: ' \tkeep\n ', repeatCount: 1, expected: 'acceptUnchanged' },
  { name: 'handoff-text-accepts-exact-utf8-budget', unit: '😀', repeatCount: 16_384, expected: 'acceptUnchanged' },
  { name: 'handoff-text-rejects-utf8-overflow', unit: '😀', repeatCount: 16_385, expected: 'reject' },
  { name: 'handoff-text-rejects-lone-surrogate', unit: '\ud800', repeatCount: 1, expected: 'reject' },
].map((fixture) => ({ kind: 'assignmentHandoffText', assignment: delegatedAssignment, ...fixture }));

const discoveryContext = { owningVoiceProject: localProject, currentTarget: remoteWork, microphoneInstanceId: remote };
const creationContext = {
  savedVoiceProject: localProject,
  currentTarget: remoteWork,
  workbenchOwnerId: '77777777-7777-4777-8777-777777777777',
  microphoneInstanceId: '88888888-8888-4888-8888-888888888888',
};
const visibility = {
  kind: 'assignmentVisibility',
  now,
  inactiveAfterDays: 7,
  isCurrent: false,
  lastSuccessfulAt: oldAt,
  status: workStatus,
};
const navigation = {
  kind: 'navigation',
  workbenchOwnerId: local,
  activeVoiceChat: voiceChatRef,
  persistentTarget: remoteWork,
};
export const VOICE_ROUTING_SEMANTIC_FIXTURES = [
  ...VOICE_ROUTING_HANDOFF_TEXT_FIXTURES,
  {
    kind: 'discovery',
    name: 'search-defaults-to-own-voice-project',
    context: discoveryContext,
    params: { scope: 'project' },
    expected: { projectRef: localProject, target: remoteWork },
  },
  {
    kind: 'discovery',
    name: 'search-foreign-owner-needs-verified-project',
    context: discoveryContext,
    params: { instanceId: remote, scope: 'project' },
    expected: 'INVALID_ARGUMENT',
  },
  {
    kind: 'discovery',
    name: 'search-foreign-cwd-is-not-inferred',
    context: discoveryContext,
    params: { projectRef: { instanceId: remote, cwd: localProject.cwd }, scope: 'project' },
    observation: 'unrecognized-project-at-owner',
    expected: 'NOT_FOUND',
  },
  {
    kind: 'discovery',
    name: 'search-all-projects-on-explicit-owner',
    context: discoveryContext,
    params: { instanceId: remote, scope: 'allProjects' },
    expected: { instanceId: remote, accessibleProjectsOnly: true, target: remoteWork },
  },
  {
    kind: 'discovery',
    name: 'search-no-results-keeps-scope-and-target',
    context: discoveryContext,
    params: { scope: 'project', query: 'missing' },
    expected: { items: [], projectRef: localProject, target: remoteWork },
  },
  { kind: 'cursorBinding', name: 'cursor-changed-filter', change: 'normalized-filter', expected: 'CURSOR_MISMATCH' },
  { kind: 'cursorBinding', name: 'cursor-changed-query', change: 'normalized-query', expected: 'CURSOR_MISMATCH' },
  {
    kind: 'cursorBinding',
    name: 'cursor-changed-owner-scope',
    change: 'resolved-owner-project-scope',
    expected: 'CURSOR_MISMATCH',
  },
  { kind: 'cursorBinding', name: 'cursor-other-principal', change: 'principal', expected: 'CURSOR_MISMATCH' },
  { kind: 'cursorBinding', name: 'cursor-revoked-access', change: 'current-access-revoked', expected: 'ACCESS_DENIED' },
  { kind: 'cursorBinding', name: 'cursor-expired-before-page', change: 'expired', expected: 'CURSOR_EXPIRED' },
  {
    kind: 'correlation',
    name: 'reply-for-different-call',
    pendingCallId: callId,
    reply: { v: 1, callId: requestId, ok: true, result: { items: [] } },
    expected: 'reject',
  },
  {
    kind: 'target',
    name: 'selection-never-dispatches',
    action: 'select',
    previousTarget: localWork,
    requestedTarget: remoteWork,
    expected: { target: remoteWork, dispatch: false },
  },
  {
    kind: 'target',
    name: 'one-off-never-selects',
    action: 'sendOneOff',
    previousTarget: localWork,
    requestedTarget: remoteWork,
    expected: { target: localWork, deliveryTarget: remoteWork },
  },
  {
    kind: 'target',
    name: 'current-retry-keeps-original-receiver',
    action: 'replayCurrentSend',
    originalTarget: localWork,
    currentTarget: remoteWork,
    requestId,
    expected: { deliveryTarget: localWork },
  },
  {
    kind: 'target',
    name: 'new-voice-chat-has-no-target',
    action: 'sendCurrent',
    previousTarget: 'absent',
    expected: { code: 'INVALID_ARGUMENT', dispatch: false },
  },
  {
    kind: 'target',
    name: 'unavailable-current-target-remains-explicit',
    action: 'sendCurrent',
    previousTarget: remoteWork,
    observation: 'owner-unavailable',
    expected: { code: 'INSTANCE_UNAVAILABLE', target: remoteWork, dispatch: false },
  },
  {
    kind: 'target',
    name: 'revoked-access-keeps-target-without-dispatch',
    action: 'sendCurrent',
    previousTarget: remoteWork,
    observation: 'access-revoked',
    expected: { code: 'ACCESS_DENIED', target: remoteWork, dispatch: false },
  },
  {
    kind: 'target',
    name: 'old-peer-never-triggers-legacy-delivery',
    action: 'sendOneOff',
    previousTarget: localWork,
    requestedTarget: remoteWork,
    observation: 'missing-required-contract',
    expected: { code: 'UNSUPPORTED_VERSION', target: localWork, dispatch: false },
  },
  {
    kind: 'creation',
    name: 'creation-defaults-to-saved-voice-project',
    context: creationContext,
    userChoice: {},
    expected: { projectRef: localProject },
  },
  {
    kind: 'creation',
    name: 'creation-honors-explicit-authorized-project',
    context: creationContext,
    userChoice: { projectRef: remoteProject },
    ownerAccess: 'authorized',
    expected: { projectRef: remoteProject },
  },
  {
    kind: 'creation',
    name: 'creation-replay-returns-committed-thread',
    previous: { params: create, threadRef: remoteWork },
    replay: create,
    expected: { threadRef: remoteWork, creates: 0 },
  },
  {
    kind: 'creation',
    name: 'creation-id-conflict-with-different-params',
    previous: { params: create, threadRef: remoteWork },
    replay: { ...create, title: 'Changed' },
    expected: 'ID_CONFLICT',
  },
  {
    kind: 'creation',
    name: 'creation-rejects-unsupported-xhigh',
    params: { ...create, model, thinkingLevel: 'xhigh' },
    availableLevels: ['off', 'high'],
    expected: 'UNSUPPORTED_OPTION',
  },
  { ...visibility, name: 'old-idle-assignment-is-inactive', expected: 'inactive' },
  { ...visibility, name: 'old-current-assignment-stays-visible', isCurrent: true, expected: 'visible' },
  {
    ...visibility,
    name: 'old-running-assignment-stays-visible',
    status: { ...workStatus, activity: 'running', runActive: true },
    expected: 'visible',
  },
  {
    ...visibility,
    name: 'old-waiting-with-run-stays-visible',
    status: { ...workStatus, activity: 'waiting', runActive: true },
    expected: 'visible',
  },
  {
    ...visibility,
    name: 'old-waiting-without-run-is-inactive',
    status: { ...workStatus, activity: 'waiting' },
    expected: 'inactive',
  },
  {
    ...visibility,
    name: 'old-queued-assignment-stays-visible',
    status: { ...workStatus, queuedCount: 1 },
    expected: 'visible',
  },
  {
    ...visibility,
    name: 'poll-and-failure-do-not-refresh-assignment',
    observations: ['list', 'poll', 'failed-action'],
    expected: { lastSuccessfulAt: oldAt, visibility: 'inactive' },
  },
  {
    ...navigation,
    name: 'd01-local-work-keeps-voice',
    action: 'openWork',
    ref: localWork,
    expected: { workbench: 'same', voice: 'preserved', target: remoteWork },
  },
  {
    ...navigation,
    name: 'd01-remote-work-opens-separate-surface',
    action: 'openWork',
    ref: remoteWork,
    expected: { workbench: 'separate-authenticated', voice: 'preserved', target: remoteWork },
  },
  {
    ...navigation,
    name: 'd01-start-b-ends-and-saves-a',
    action: 'startVoice',
    ref: voiceB,
    expected: { previous: 'ended-and-saved', next: voiceB, previousTarget: remoteWork },
  },
  {
    ...navigation,
    name: 'd01-explicit-end-keeps-delivered-work-running',
    action: 'endVoice',
    ref: voiceChatRef,
    deliveredWork: { threadRef: remoteWork, state: 'running' },
    expected: { voice: 'ended-and-saved', work: 'continues' },
  },
  {
    kind: 'navigation',
    name: 'd01-open-saved-a-only-views-history',
    action: 'openVoice',
    ref: voiceChatRef,
    expected: { audio: 'stopped', view: 'history' },
  },
  {
    kind: 'navigation',
    name: 'd01-explicit-resume-restores-own-context',
    action: 'resumeVoice',
    ref: voiceChatRef,
    savedTarget: remoteWork,
    expected: { audio: 'start', context: voiceChatRef, transcript: voiceChatRef, target: remoteWork },
  },
  {
    kind: 'navigation',
    name: 'unknown-workbench-owner-preserves-origin',
    action: 'openWork',
    ref: remoteWork,
    observedOwnerAccess: 'unknown',
    expected: { opened: false, voice: 'preserved' },
  },
  {
    kind: 'surfaceCapture',
    name: 'same-surface-capture-mode-conflict',
    incumbent: { surfaceId: 'desktop-a', mode: 'dictation' },
    proposed: { surfaceId: 'desktop-a', mode: 'liveVoice' },
    expected: 'busy',
  },
  {
    kind: 'surfaceCapture',
    name: 'different-surfaces-keep-own-claims',
    incumbent: { surfaceId: 'desktop-a', mode: 'liveVoice' },
    proposed: { surfaceId: 'desktop-b', mode: 'liveVoice' },
    expected: 'independent',
  },
  {
    kind: 'surfaceCapture',
    name: 'ending-a-preserves-different-voice-chat-on-b',
    ending: { surfaceId: 'desktop-a', voiceChatRef },
    other: { surfaceId: 'desktop-b', voiceChatRef: voiceB },
    expected: { otherSession: 'continues', otherCapture: 'continues' },
  },
] as const;
