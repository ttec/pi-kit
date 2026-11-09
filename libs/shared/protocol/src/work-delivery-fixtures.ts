const instanceId = '11111111-1111-4111-8111-111111111111';
const requestId = '22222222-2222-4222-8222-222222222222';
const attemptId = '33333333-3333-4333-8333-333333333333';
const confirmationId = '44444444-4444-4444-8444-444444444444';
const otherId = '55555555-5555-4555-8555-555555555555';
const threadRef = { instanceId, threadId: 'original-work-thread' };
const time = '2026-11-09T12:00:00.000Z';
const identity = { requestId, threadRef };
const params = { target: threadRef, requestId, text: '  Preserve exact text.\n' };
const call = { v: 1, callId: confirmationId, op: 'sendChatMessage', params };
const reply = { v: 1, callId: confirmationId, ok: true };
const received = {
  ...identity,
  deliveryRevision: 0,
  receipt: 'confirmed',
  receiptAt: time,
  status: 'unknown',
  reason: 'AWAITING_DISPATCH',
  retry: 'notNeeded',
};
const queued = {
  ...identity,
  deliveryRevision: 1,
  receipt: 'confirmed',
  receiptAt: time,
  status: 'queued',
  queueAcceptedAt: time,
  retry: 'notNeeded',
};
const visible = {
  ...identity,
  deliveryRevision: 2,
  receipt: 'confirmed',
  receiptAt: time,
  status: 'visible',
  messageId: 'actual-saved-user-entry',
  visibleAt: time,
  retry: 'notNeeded',
};
const unknown = {
  ...identity,
  deliveryRevision: 3,
  receipt: 'confirmed',
  receiptAt: time,
  status: 'unknown',
  reason: 'ATTEMPT_UNRESOLVED',
  retry: 'blockedUnknown',
};
const binding = {
  ...identity,
  confirmationId,
  expectedDeliveryRevision: 3,
  callerId: 'authenticated-caller',
  previousAttemptId: attemptId,
};
const continuity = {
  state: 'witnessMatched',
  ownerInstanceId: instanceId,
  registerId: requestId,
  witnessId: confirmationId,
  witnessRevision: 1,
};
const retry = {
  observed: binding,
  confirmation: binding,
  continuity,
  previousAttempt: { state: 'closedBeforeSdk', attemptId, fenceId: confirmationId, nonacceptance: 'noSdkInvocation' },
};
const recordBase = { ...identity, deliveryRevision: 0, receiptAt: time };
const claimed = { attemptId, artifactHash: 'a'.repeat(64), claimId: confirmationId };
const visibleRecord = {
  ...recordBase,
  ...claimed,
  deliveryRevision: 2,
  state: 'visible',
  messageId: visible.messageId,
  visibleAt: time,
  association: { kind: 'hostReceiptStore', proofId: 'host-receipt-row' },
};
const tracked = { queueEntryId: confirmationId, requestId, kind: 'steer', text: 'same' };
const stableTarget = { threadRef, queueEntryId: confirmationId, expectedRevision: 3 };
const lostReply = {
  ...identity,
  deliveryRevision: 0,
  status: 'unknown',
  receipt: 'notConfirmed',
  reason: 'REPLY_LOST',
  retry: 'blockedUnknown',
};
const laterProjections = [
  {
    name: 'dispatching',
    record: { ...recordBase, ...claimed, deliveryRevision: 3, state: 'dispatching' },
    delivery: unknown,
  },
  { name: 'handled', record: { ...recordBase, ...claimed, deliveryRevision: 3, state: 'handled' }, delivery: unknown },
  { name: 'visible', record: visibleRecord, delivery: visible },
  {
    name: 'unknown',
    record: { ...recordBase, deliveryRevision: 3, state: 'unknown', attemptId, reason: 'ATTEMPT_UNRESOLVED' },
    delivery: unknown,
  },
  {
    name: 'failed',
    record: {
      ...recordBase,
      state: 'failed',
      reason: 'REJECTED',
      nonacceptance: { state: 'neverClaimed', attemptId: null, nonacceptance: 'noSdkInvocation' },
    },
    delivery: {
      ...identity,
      deliveryRevision: 0,
      receipt: 'confirmed',
      receiptAt: time,
      status: 'failed',
      reason: 'REJECTED',
      retry: 'sameIdAfterConfirmation',
    },
  },
];
const sdkQueueRecord = {
  ...recordBase,
  ...claimed,
  state: 'sdkQueued',
  queueEntryId: confirmationId,
  queueAcceptedAt: time,
  sdkAcceptedAt: time,
};
const excludedQueueProof = {
  state: 'excludedFromSdkQueue',
  attemptId,
  fenceId: confirmationId,
  nonacceptance: 'noSdkDelivery',
};
const excludedQueueRecord = {
  ...recordBase,
  deliveryRevision: 4,
  state: 'failed',
  reason: 'CANCELLED_BEFORE_DELIVERY',
  queueAcceptedAt: time,
  nonacceptance: excludedQueueProof,
};
const excludedQueueDelivery = {
  ...queued,
  deliveryRevision: 4,
  status: 'failed',
  reason: 'CANCELLED_BEFORE_DELIVERY',
  retry: 'notNeeded',
};

type Fixture = { name: string; schema: string; valid: boolean; input: unknown; expected?: unknown };
const valid = (name: string, schema: string, input: unknown, expected: unknown = input): Fixture => ({
  name: `delivery-${name}`,
  schema,
  valid: true,
  input,
  expected,
});
const invalid = (name: string, schema: string, input: unknown): Fixture => ({
  name: `delivery-${name}`,
  schema,
  valid: false,
  input,
});

/** Deterministic vectors consumed by the Zod exporter and downstream cross-language semantic validators. */
export const WORK_DELIVERY_CONTRACT_FIXTURES: readonly Fixture[] = [
  valid('exact-text-default-busy-preference', 'SendChatMessageCall', call, {
    ...call,
    params: { ...params, delivery: 'steer' },
  }),
  valid('current-resolution-request', 'SendChatMessageParams', { ...params, target: 'current', delivery: 'followUp' }),
  valid('explicit-confirmation-is-only-a-lookup', 'SendChatMessageParams', {
    ...params,
    delivery: 'steer',
    retryConfirmation: { confirmationId, expectedDeliveryRevision: 3 },
  }),
  invalid('unsupported-version', 'SendChatMessageCall', { ...call, v: 2 }),
  invalid('extra-call-field', 'SendChatMessageCall', { ...call, authenticated: true }),
  invalid('no-plugin-forwarded-props', 'SendChatMessageCall', {
    ...call,
    params: { ...params, forwardedProps: { fileRefs: ['secret.txt'] } },
  }),
  invalid('no-plugin-prepared-payload', 'SendChatMessageCall', {
    ...call,
    params: { ...params, artifactHash: 'a'.repeat(64) },
  }),
  invalid('no-plugin-confirmation-boolean', 'SendChatMessageCall', {
    ...call,
    params: { ...params, retryConfirmation: { confirmationId, expectedDeliveryRevision: 3, confirmed: true } },
  }),
  invalid('no-target-path', 'SendChatMessageParams', { ...params, target: { ...threadRef, cwd: '/private' } }),
  invalid('reject-blank', 'SendChatMessageParams', { ...params, text: '\n\t ' }),
  invalid('ecmascript-feff-is-blank', 'SendChatMessageParams', { ...params, text: '\uFEFF' }),
  valid('ecmascript-0085-is-exact-nonblank', 'SendChatMessageParams', { ...params, text: '\u0085', delivery: 'steer' }),
  invalid('reject-unpaired-surrogate', 'SendChatMessageParams', { ...params, text: '\ud800' }),
  valid('utf8-text-boundary', 'SendChatMessageParams', { ...params, text: '😀'.repeat(16384), delivery: 'steer' }),
  invalid('utf8-text-overflow', 'SendChatMessageParams', { ...params, text: '😀'.repeat(16384) + 'a' }),
  valid('receipt-only', 'DeliveryResult', received),
  valid('durable-queue-acceptance', 'DeliveryResult', queued),
  valid('verified-visible-entry', 'DeliveryResult', visible),
  valid('possible-side-effect-unknown', 'DeliveryResult', unknown),
  valid('lost-intake-reply', 'DeliveryResult', {
    ...identity,
    deliveryRevision: 0,
    status: 'unknown',
    receipt: 'notConfirmed',
    reason: 'REPLY_LOST',
    retry: 'blockedUnknown',
  }),
  invalid('receipt-is-not-queue', 'DeliveryResult', { ...received, status: 'queued' }),
  invalid('receipt-is-not-visible', 'DeliveryResult', { ...received, status: 'visible' }),
  invalid('echo-is-not-entry-proof', 'DeliveryResult', { ...received, messageId: 'stream-echo' }),
  invalid('unknown-never-user-overridden', 'DeliveryResult', { ...unknown, retry: 'sameIdAfterConfirmation' }),
  invalid('no-queue-before-receipt', 'DeliveryResult', { ...queued, queueAcceptedAt: '2026-11-09T11:59:59.999Z' }),
  invalid('no-visible-before-receipt', 'DeliveryResult', { ...visible, visibleAt: '2026-11-09T11:59:59.999Z' }),
  valid('send-reply', 'SendChatMessageReply', { ...reply, result: received }),
  valid('status-call-original-target', 'GetDeliveryStatusCall', { ...call, op: 'getDeliveryStatus', params: identity }),
  invalid('status-never-resolves-current', 'GetDeliveryStatusParams', { requestId, threadRef: 'current' }),
  valid('status-found', 'GetDeliveryStatusReply', { ...reply, result: { found: true, delivery: visible } }),
  valid('status-absence-requires-owner-continuity', 'GetDeliveryStatusResult', { found: false, ...identity }),
  invalid('status-outage-is-not-absence', 'GetDeliveryStatusResult', { found: false, ...identity, unavailable: true }),
  valid('status-unavailable-error', 'GetDeliveryStatusReply', {
    v: 1,
    callId: confirmationId,
    ok: false,
    error: { code: 'INSTANCE_UNAVAILABLE', message: 'The original owner is unavailable.', recovery: 'retryRead' },
  }),
  valid('retry-closed-fenced-nonacceptance', 'WorkRetryConsistency', retry),
  invalid('retry-sdk-queue-exclusion-is-not-consent-proof', 'WorkRetryConsistency', {
    ...retry,
    previousAttempt: excludedQueueProof,
  }),
  valid('sdk-queue-exclusion-projection', 'WorkDeliveryProjection', {
    record: excludedQueueRecord,
    delivery: excludedQueueDelivery,
  }),
  invalid('sdk-queue-exclusion-cannot-authorize-retry', 'WorkDeliveryProjection', {
    record: excludedQueueRecord,
    delivery: { ...excludedQueueDelivery, retry: 'sameIdAfterConfirmation' },
  }),
  valid('sdk-queue-supersession-projection', 'WorkDeliveryProjection', {
    record: { ...excludedQueueRecord, reason: 'SUPERSEDED' },
    delivery: { ...excludedQueueDelivery, reason: 'SUPERSEDED' },
  }),
  invalid('sdk-queue-exclusion-preserves-historical-acceptance', 'WorkDeliveryRecord', {
    ...recordBase,
    deliveryRevision: 4,
    state: 'failed',
    reason: 'CANCELLED_BEFORE_DELIVERY',
    nonacceptance: excludedQueueProof,
  }),
  ...[
    ['caller', { ...binding, callerId: 'other-caller' }],
    ['request', { ...binding, requestId: otherId }],
    ['owner', { ...binding, threadRef: { ...threadRef, instanceId: otherId } }],
    ['thread', { ...binding, threadRef: { ...threadRef, threadId: 'replacement-thread' } }],
    ['revision', { ...binding, expectedDeliveryRevision: 2 }],
    ['confirmation', { ...binding, confirmationId: otherId }],
    ['attempt', { ...binding, previousAttemptId: otherId }],
  ].map(([name, confirmation]) =>
    invalid(`retry-wrong-${String(name)}`, 'WorkRetryConsistency', { ...retry, confirmation }),
  ),
  invalid('retry-wrong-fenced-attempt', 'WorkRetryConsistency', {
    ...retry,
    previousAttempt: { ...retry.previousAttempt, attemptId: otherId },
  }),
  ...['sdkAccepted', 'ambiguous', 'open'].map((state) =>
    invalid(`retry-${state}-blocked`, 'WorkRetryConsistency', {
      ...retry,
      previousAttempt: { ...retry.previousAttempt, state },
    }),
  ),
  ...['missing', 'mismatched', 'unprovable'].map((state) =>
    invalid(`retry-continuity-${state}`, 'WorkRetryConsistency', {
      ...retry,
      continuity: { state, ownerInstanceId: instanceId },
    }),
  ),
  invalid('retry-witness-wrong-owner', 'WorkRetryConsistency', {
    ...retry,
    continuity: { ...continuity, ownerInstanceId: otherId },
  }),
  invalid('same-db-epoch-is-not-continuity', 'WorkContinuityObservation', {
    state: 'witnessMatched',
    ownerInstanceId: instanceId,
    epoch: 1,
  }),
  valid('retry-never-claimed', 'WorkRetryConsistency', {
    ...retry,
    observed: { ...binding, previousAttemptId: null },
    confirmation: { ...binding, previousAttemptId: null },
    previousAttempt: { state: 'neverClaimed', attemptId: null, nonacceptance: 'noSdkInvocation' },
  }),
  valid('retry-positively-continuous-absence', 'WorkRetryConsistency', {
    ...retry,
    observed: { ...binding, previousAttemptId: null },
    confirmation: { ...binding, previousAttemptId: null },
    previousAttempt: { state: 'absent', attemptId: null, nonacceptance: 'continuousRegisterAbsence' },
  }),
  valid('capability-absent', 'WorkCapabilityObservation', { state: 'unsupported', reason: 'absent' }),
  valid('capability-stale', 'WorkCapabilityObservation', { state: 'unverified', reason: 'stale' }),
  valid('access-denial-distinct', 'WorkCapabilityObservation', { state: 'accessDenied' }),
  valid('transport-unavailable-distinct', 'WorkCapabilityObservation', { state: 'unavailable' }),
  invalid('capability-parse-is-not-authority', 'WorkCapabilityObservation', {
    state: 'advertised',
    authenticated: true,
    evidence: {},
  }),
  valid('received-projection', 'WorkDeliveryProjection', {
    record: { ...recordBase, state: 'received' },
    delivery: received,
  }),
  ...laterProjections.flatMap(({ name, record, delivery }) => [
    invalid(`${name}-cannot-invent-outbox-evidence`, 'WorkDeliveryProjection', {
      record,
      delivery: { ...delivery, queueAcceptedAt: time },
    }),
    valid(`${name}-retains-persisted-outbox-evidence`, 'WorkDeliveryProjection', {
      record: { ...record, queueAcceptedAt: time },
      delivery: { ...delivery, queueAcceptedAt: time },
    }),
    invalid(`${name}-cannot-omit-persisted-outbox-evidence`, 'WorkDeliveryProjection', {
      record: { ...record, queueAcceptedAt: time },
      delivery,
    }),
  ]),
  invalid('handled-outbox-evidence-time-mismatch', 'WorkDeliveryProjection', {
    record: { ...recordBase, ...claimed, deliveryRevision: 3, state: 'handled', queueAcceptedAt: time },
    delivery: { ...unknown, queueAcceptedAt: '2026-11-09T12:00:01.000Z' },
  }),
  invalid('sdk-acceptance-before-receipt', 'WorkDeliveryRecord', {
    ...sdkQueueRecord,
    sdkAcceptedAt: '2026-11-09T11:59:59.000Z',
  }),
  invalid('sdk-acceptance-before-outbox', 'WorkDeliveryRecord', {
    ...sdkQueueRecord,
    queueAcceptedAt: '2026-11-09T12:00:02.000Z',
    sdkAcceptedAt: '2026-11-09T12:00:01.000Z',
  }),
  invalid('sdk-outbox-before-receipt', 'WorkDeliveryRecord', {
    ...sdkQueueRecord,
    queueAcceptedAt: '2026-11-09T11:59:59.000Z',
  }),
  valid('sdk-acceptance-after-receipt-and-outbox', 'WorkDeliveryRecord', {
    ...sdkQueueRecord,
    queueAcceptedAt: '2026-11-09T12:00:01.000Z',
    sdkAcceptedAt: '2026-11-09T12:00:02.000Z',
  }),
  valid('outbox-queued-projection', 'WorkDeliveryProjection', {
    record: {
      ...recordBase,
      deliveryRevision: 1,
      state: 'queued',
      queueEntryId: confirmationId,
      queueAcceptedAt: time,
    },
    delivery: queued,
  }),
  valid('sdk-acceptance-is-queued', 'WorkDeliveryProjection', {
    record: {
      ...recordBase,
      ...claimed,
      deliveryRevision: 1,
      state: 'sdkQueued',
      queueEntryId: confirmationId,
      queueAcceptedAt: time,
      sdkAcceptedAt: time,
    },
    delivery: queued,
  }),
  invalid('sdk-acceptance-is-not-visible', 'WorkDeliveryProjection', {
    record: {
      ...recordBase,
      ...claimed,
      deliveryRevision: 2,
      state: 'sdkQueued',
      queueEntryId: confirmationId,
      queueAcceptedAt: time,
      sdkAcceptedAt: time,
    },
    delivery: visible,
  }),
  valid('durable-claim-is-unknown', 'WorkDeliveryProjection', {
    record: { ...recordBase, ...claimed, deliveryRevision: 3, state: 'dispatching' },
    delivery: unknown,
  }),
  valid('safe-pre-handoff-failure', 'WorkDeliveryProjection', {
    record: {
      ...recordBase,
      state: 'failed',
      reason: 'REJECTED',
      nonacceptance: { state: 'neverClaimed', attemptId: null, nonacceptance: 'noSdkInvocation' },
    },
    delivery: {
      ...identity,
      deliveryRevision: 0,
      receipt: 'confirmed',
      receiptAt: time,
      status: 'failed',
      reason: 'REJECTED',
      retry: 'sameIdAfterConfirmation',
    },
  }),
  invalid('sdk-handled-is-not-safe-failure', 'WorkDeliveryRecord', {
    ...recordBase,
    state: 'failed',
    reason: 'REJECTED',
    nonacceptance: { state: 'handled', attemptId, nonacceptance: 'noSdkInvocation' },
  }),
  valid('handled-projection-unknown', 'WorkDeliveryProjection', {
    record: { ...recordBase, ...claimed, deliveryRevision: 3, state: 'handled' },
    delivery: unknown,
  }),
  invalid('handled-not-visible', 'WorkDeliveryProjection', {
    record: { ...recordBase, ...claimed, deliveryRevision: 2, state: 'handled' },
    delivery: visible,
  }),
  valid('visible-projection', 'WorkDeliveryProjection', { record: visibleRecord, delivery: visible }),
  invalid('wrong-saved-entry', 'WorkDeliveryProjection', {
    record: visibleRecord,
    delivery: { ...visible, messageId: 'same-text-other-entry' },
  }),
  invalid('custom-link-is-forgeable', 'WorkDeliveryRecord', {
    ...visibleRecord,
    association: { kind: 'customEntry', proofId: 'matching-custom-type-and-ids' },
  }),
  valid('monotonic-progress', 'WorkDeliveryAdvance', { previous: queued, next: { ...visible, queueAcceptedAt: time } }),
  valid('outbox-history-survives-live-queue-loss', 'WorkDeliveryAdvance', {
    previous: queued,
    next: { ...unknown, queueAcceptedAt: time },
  }),
  invalid('outbox-history-cannot-disappear', 'WorkDeliveryAdvance', { previous: queued, next: unknown }),
  invalid('outbox-history-time-cannot-change', 'WorkDeliveryAdvance', {
    previous: queued,
    next: { ...unknown, queueAcceptedAt: '2026-11-09T12:00:01.000Z' },
  }),
  valid('lost-reply-to-first-authoritative-receipt', 'WorkDeliveryAdvance', { previous: lostReply, next: received }),
  valid('transport-placeholder-outside-receiver-ordering', 'WorkDeliveryAdvance', {
    previous: { ...lostReply, deliveryRevision: 9 },
    next: received,
  }),
  invalid('initial-authoritative-equal-revision-rejected', 'WorkDeliveryAdvance', {
    previous: received,
    next: received,
  }),
  invalid('confirmed-receipt-cannot-become-transport-uncertainty', 'WorkDeliveryAdvance', {
    previous: received,
    next: { ...lostReply, deliveryRevision: 1 },
  }),
  invalid('stale-status', 'WorkDeliveryAdvance', { previous: queued, next: received }),
  invalid('equal-revision-not-an-advance', 'WorkDeliveryAdvance', { previous: queued, next: queued }),
  invalid('visible-never-downgraded', 'WorkDeliveryAdvance', { previous: visible, next: unknown }),
  invalid('advance-wrong-request', 'WorkDeliveryAdvance', {
    previous: queued,
    next: { ...visible, requestId: otherId },
  }),
  invalid('advance-wrong-owner', 'WorkDeliveryAdvance', {
    previous: queued,
    next: { ...visible, threadRef: { ...threadRef, instanceId: otherId } },
  }),
  valid('stable-queue-target', 'StableQueueTarget', { threadRef, queueEntryId: confirmationId, expectedRevision: 3 }),
  valid('tracked-queue-merge-command', 'TrackedQueueEdit', { kind: 'merge', target: stableTarget }),
  valid('tracked-queue-replace-command', 'TrackedQueueEdit', {
    kind: 'replace',
    target: stableTarget,
    text: '  revised\n',
  }),
  invalid('tracked-queue-command-rejects-positional', 'TrackedQueueEdit', {
    kind: 'remove',
    target: { kind: 'steer', index: 0, text: 'same' },
  }),
  invalid('tracked-queue-replace-requires-nonblank-text', 'TrackedQueueEdit', {
    kind: 'replace',
    target: stableTarget,
    text: ' ',
  }),
  invalid('tracked-queue-merge-forbids-replacement-text', 'TrackedQueueEdit', {
    kind: 'merge',
    target: stableTarget,
    text: 'same',
  }),
  invalid('tracked-queue-no-positional-fallback', 'StableQueueTarget', {
    threadRef,
    index: 0,
    kind: 'steer',
    text: 'same',
    expectedRevision: 3,
  }),
  valid('equal-text-distinct-queue-ids', 'TrackedQueueSnapshot', {
    threadRef,
    revision: 3,
    entries: [tracked, { ...tracked, requestId: otherId, queueEntryId: otherId }],
  }),
  invalid('duplicate-queue-id', 'TrackedQueueSnapshot', { threadRef, revision: 3, entries: [tracked, tracked] }),
  valid('legacy-queue-display', 'QueueSnapshot', { steering: ['same'], followUp: [] }),
  valid('unverified-queue-display', 'QueueSnapshot', { steering: ['same'], followUp: [], editingBlocked: true }),
  valid('verified-queue-display', 'QueueSnapshot', {
    steering: ['same'],
    followUp: [],
    tracked: { threadRef, revision: 3, entries: [tracked] },
    trackedRows: { steering: [tracked.queueEntryId], followUp: [] },
  }),
  invalid('blocked-queue-cannot-include-identity', 'QueueSnapshot', {
    steering: ['same'],
    followUp: [],
    editingBlocked: true,
    tracked: { threadRef, revision: 3, entries: [tracked] },
    trackedRows: { steering: [tracked.queueEntryId], followUp: [] },
  }),
  invalid('partial-queue-evidence-cannot-be-legacy', 'QueueSnapshot', {
    steering: ['same'],
    followUp: [],
    tracked: { threadRef, revision: 3, entries: [tracked] },
  }),
  invalid('misaligned-queue-evidence-cannot-be-legacy', 'QueueSnapshot', {
    steering: ['same'],
    followUp: [],
    tracked: { threadRef, revision: 3, entries: [tracked] },
    trackedRows: { steering: [null], followUp: [] },
  }),
];
