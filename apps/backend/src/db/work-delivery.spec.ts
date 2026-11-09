import { describe, expect, it } from 'vitest';
import { WorkDeliveryProjectionSchema, type DeliveryResult, type WorkDeliveryRecord } from '@pi-kit/protocol';
import { advanceWorkObservation, projectWorkDelivery, recoverWorkDelivery } from './work-delivery';

const identity = {
  requestId: '10000000-0000-4000-8000-000000000001',
  threadRef: { instanceId: '20000000-0000-4000-8000-000000000001', threadId: 'original-thread' },
};
const receiptAt = '2026-11-09T10:00:00.000Z';
const queueAcceptedAt = '2026-11-09T10:00:01.000Z';
const received: WorkDeliveryRecord = { ...identity, state: 'received', deliveryRevision: 0, receiptAt };
const queued: WorkDeliveryRecord = {
  ...identity,
  state: 'queued',
  deliveryRevision: 1,
  receiptAt,
  queueAcceptedAt,
  queueEntryId: '30000000-0000-4000-8000-000000000001',
};
const claim = {
  attemptId: '40000000-0000-4000-8000-000000000001',
  claimId: '50000000-0000-4000-8000-000000000001',
  artifactHash: 'a'.repeat(64),
};

describe('work delivery evidence projection', () => {
  it('does not present receipt alone as queue acceptance', () => {
    const result = projectWorkDelivery(received);
    expect(result).toEqual({
      ...identity,
      deliveryRevision: 0,
      receipt: 'confirmed',
      receiptAt,
      status: 'unknown',
      reason: 'AWAITING_DISPATCH',
      retry: 'notNeeded',
    });
    expect(WorkDeliveryProjectionSchema.safeParse({ record: received, delivery: result }).success).toBe(true);
  });

  it.each(['dispatching', 'handled'] as const)(
    'keeps %s unknown while preserving historical outbox acceptance',
    (state) => {
      const record: WorkDeliveryRecord = {
        ...identity,
        ...claim,
        receiptAt,
        queueAcceptedAt,
        state,
        deliveryRevision: 3,
      };
      expect(projectWorkDelivery(record)).toEqual({
        ...identity,
        receipt: 'confirmed',
        receiptAt,
        queueAcceptedAt,
        deliveryRevision: 3,
        status: 'unknown',
        reason: 'ATTEMPT_UNRESOLVED',
        retry: 'blockedUnknown',
      });
    },
  );

  it('only projects visibility from the durable verified association record', () => {
    const record: WorkDeliveryRecord = {
      ...identity,
      ...claim,
      receiptAt,
      queueAcceptedAt,
      state: 'visible',
      deliveryRevision: 4,
      messageId: 'actual-saved-entry',
      visibleAt: '2026-11-09T10:00:03.000Z',
      association: { kind: 'hostReceiptStore', proofId: 'owned-proof' },
    };
    expect(projectWorkDelivery(record)).toMatchObject({
      status: 'visible',
      messageId: 'actual-saved-entry',
      visibleAt: record.visibleAt,
      retry: 'notNeeded',
      queueAcceptedAt,
    });
  });
});

describe('work delivery restart classification', () => {
  it('does not invent an attempt for a never-claimed queue', () => {
    expect(recoverWorkDelivery(queued)).toEqual(queued);
  });

  it.each(['dispatching', 'handled', 'sdkQueued'] as const)('never requeues an unresolved %s attempt', (state) => {
    const record: WorkDeliveryRecord =
      state === 'sdkQueued'
        ? {
            ...queued,
            ...claim,
            state,
            deliveryRevision: 3,
            sdkAcceptedAt: '2026-11-09T10:00:02.000Z',
          }
        : { ...identity, ...claim, receiptAt, queueAcceptedAt, state, deliveryRevision: 3 };
    const recovered = recoverWorkDelivery(record);
    expect(recovered).toEqual({
      ...identity,
      receiptAt,
      queueAcceptedAt,
      state: 'unknown',
      attemptId: claim.attemptId,
      deliveryRevision: 4,
      reason: 'ATTEMPT_UNRESOLVED',
    });
    expect(projectWorkDelivery(recovered)).toMatchObject({ status: 'unknown', retry: 'blockedUnknown' });
    expect(recoverWorkDelivery(recovered)).toEqual(recovered);
  });
});

describe('authoritative receiver observation advancement', () => {
  const transportUnknown: DeliveryResult = {
    ...identity,
    deliveryRevision: 0,
    receipt: 'notConfirmed',
    status: 'unknown',
    reason: 'REPLY_LOST',
    retry: 'blockedUnknown',
  };

  it('reconciles the first authoritative revision zero after transport uncertainty', () => {
    const initial = projectWorkDelivery(received);
    expect(advanceWorkObservation(transportUnknown, initial)).toEqual(initial);
  });

  it('does not let an equal or stale authoritative observation replace later evidence', () => {
    const current = projectWorkDelivery(queued);
    expect(() => advanceWorkObservation(current, projectWorkDelivery(received))).toThrow();
    expect(() =>
      advanceWorkObservation(current, { ...current, status: 'unknown', reason: 'REPLY_LOST', retry: 'blockedUnknown' }),
    ).toThrow();
  });

  it('rejects a newer observation that removes historical queue acceptance', () => {
    const current = projectWorkDelivery(queued);
    const withoutQueue: DeliveryResult = {
      ...identity,
      receipt: 'confirmed',
      receiptAt,
      deliveryRevision: 2,
      status: 'unknown',
      reason: 'ATTEMPT_UNRESOLVED',
      retry: 'blockedUnknown',
    };
    expect(() => advanceWorkObservation(current, withoutQueue)).toThrow();
  });

  it('rejects any observation for a replacement owner or target', () => {
    const next = projectWorkDelivery(received);
    expect(() =>
      advanceWorkObservation(transportUnknown, {
        ...next,
        threadRef: { ...next.threadRef, threadId: 'replacement-thread' },
      }),
    ).toThrow();
  });
});
