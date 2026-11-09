import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { WORK_DELIVERY_CONTRACT } from './work-delivery-contract';
import { WORK_DELIVERY_CONTRACT_FIXTURES } from './work-delivery-fixtures';
import {
  DeliveryResultSchema,
  GetDeliveryStatusCallSchema,
  SendChatMessageCallSchema,
  WorkRetryConsistencySchema,
} from './work-delivery';

const instanceId = '11111111-1111-4111-8111-111111111111';
const requestId = '22222222-2222-4222-8222-222222222222';
const attemptId = '33333333-3333-4333-8333-333333333333';
const confirmationId = '44444444-4444-4444-8444-444444444444';
const threadRef = { instanceId, threadId: 'work-thread' };
const time = '2026-11-09T12:00:00.000Z';
const call = {
  v: 1,
  callId: requestId,
  op: 'sendChatMessage',
  params: { target: threadRef, requestId, text: '  exact\n' },
};
const received = {
  requestId,
  threadRef,
  deliveryRevision: 0,
  receipt: 'confirmed',
  receiptAt: time,
  status: 'unknown',
  reason: 'AWAITING_DISPATCH',
  retry: 'notNeeded',
};
const retryBinding = {
  callerId: 'authenticated-host-caller',
  requestId,
  threadRef,
  expectedDeliveryRevision: 3,
  confirmationId,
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
  observed: retryBinding,
  confirmation: retryBinding,
  continuity,
  previousAttempt: { attemptId, state: 'closedBeforeSdk', fenceId: confirmationId, nonacceptance: 'noSdkInvocation' },
};

describe('durable work delivery boundaries', () => {
  it('preserves exact text and normalizes the delivery default once', () => {
    expect(SendChatMessageCallSchema.parse(call).params).toEqual({ ...call.params, delivery: 'steer' });
  });

  it.each(['forwardedProps', 'images', 'chips', 'prepared', 'confirmed'])('rejects plugin injection of %s', (key) => {
    expect(SendChatMessageCallSchema.safeParse({ ...call, params: { ...call.params, [key]: {} } }).success).toBe(false);
  });

  it('enforces text bytes, Unicode and nonblank input without trimming accepted content', () => {
    for (const text of [' ', '\ud800', '😀'.repeat(16384) + 'a']) {
      expect(SendChatMessageCallSchema.safeParse({ ...call, params: { ...call.params, text } }).success).toBe(false);
    }
    expect(
      SendChatMessageCallSchema.safeParse({ ...call, params: { ...call.params, text: '😀'.repeat(16384) } }).success,
    ).toBe(true);
  });

  it('rejects unsupported versions and mutable current targets on status reads', () => {
    expect(SendChatMessageCallSchema.safeParse({ ...call, v: 2 }).success).toBe(false);
    expect(
      GetDeliveryStatusCallSchema.safeParse({
        ...call,
        op: 'getDeliveryStatus',
        params: { threadRef: 'current', requestId },
      }).success,
    ).toBe(false);
  });

  it('distinguishes receipt from queue acceptance and actual visible arrival', () => {
    expect(DeliveryResultSchema.safeParse(received).success).toBe(true);
    expect(DeliveryResultSchema.safeParse({ ...received, status: 'queued' }).success).toBe(false);
    expect(DeliveryResultSchema.safeParse({ ...received, status: 'visible' }).success).toBe(false);
    expect(DeliveryResultSchema.safeParse({ ...received, messageId: 'echo' }).success).toBe(false);
  });

  it('does not promote handled or an ambiguous attempt to visible or retryable', () => {
    expect(
      DeliveryResultSchema.safeParse({ ...received, reason: 'ATTEMPT_UNRESOLVED', retry: 'blockedUnknown' }).success,
    ).toBe(true);
    expect(
      DeliveryResultSchema.safeParse({ ...received, reason: 'ATTEMPT_UNRESOLVED', retry: 'sameIdAfterConfirmation' })
        .success,
    ).toBe(false);
  });

  it('requires exact confirmation binding and a closed attempt with nonacceptance', () => {
    expect(WorkRetryConsistencySchema.safeParse(retry).success).toBe(true);
    for (const confirmation of [
      { ...retryBinding, callerId: 'other-caller' },
      { ...retryBinding, requestId: attemptId },
      { ...retryBinding, threadRef: { ...threadRef, instanceId: attemptId } },
      { ...retryBinding, expectedDeliveryRevision: 2 },
      { ...retryBinding, previousAttemptId: requestId },
    ])
      expect(WorkRetryConsistencySchema.safeParse({ ...retry, confirmation }).success).toBe(false);
    for (const state of ['sdkAccepted', 'ambiguous', 'open']) {
      expect(
        WorkRetryConsistencySchema.safeParse({ ...retry, previousAttempt: { ...retry.previousAttempt, state } })
          .success,
      ).toBe(false);
    }
  });

  it('blocks retries without positive external continuity evidence', () => {
    for (const state of ['missing', 'mismatched', 'unprovable']) {
      expect(
        WorkRetryConsistencySchema.safeParse({ ...retry, continuity: { state, ownerInstanceId: instanceId } }).success,
      ).toBe(false);
    }
    expect(
      WorkRetryConsistencySchema.safeParse({ ...retry, continuity: { ...continuity, ownerInstanceId: attemptId } })
        .success,
    ).toBe(false);
    expect(
      WorkRetryConsistencySchema.safeParse({ ...retry, continuity: { state: 'witnessMatched', epoch: 1 } }).success,
    ).toBe(false);
  });
});

describe('C-D conformance surface', () => {
  const schemas = new Map<string, z.ZodType>(Object.entries(WORK_DELIVERY_CONTRACT.schemas));
  for (const fixture of WORK_DELIVERY_CONTRACT_FIXTURES) {
    it(fixture.name, () => {
      const schema = schemas.get(fixture.schema);
      expect(schema).toBeDefined();
      const result = schema!.safeParse(JSON.parse(JSON.stringify(fixture.input)));
      expect(result.success).toBe(fixture.valid);
      if (result.success) expect(result.data).toEqual(JSON.parse(JSON.stringify(fixture.expected)));
    });
  }

  it('exports every operation and observation without open object escape hatches', () => {
    for (const [name, schema] of schemas) {
      expect(schema.meta()?.id).toBe(name);
      for (const io of ['input', 'output'] as const) {
        const json = z.toJSONSchema(schema, { target: 'draft-2020-12', io, unrepresentable: 'throw' });
        expect(JSON.stringify(json)).not.toContain('"additionalProperties":true');
      }
    }
  });

  it('bounds raw structured-clone objects before recursive parsing', () => {
    const cyclic: Record<string, unknown> = { ...call };
    cyclic['cycle'] = cyclic;
    expect(SendChatMessageCallSchema.safeParse(cyclic).success).toBe(false);
    let deep: unknown = {};
    for (let depth = 0; depth < 65; depth++) deep = { child: deep };
    expect(SendChatMessageCallSchema.safeParse({ ...call, deep }).success).toBe(false);
    expect(SendChatMessageCallSchema.safeParse(JSON.parse('{"__proto__":{}}')).success).toBe(false);
  });
});
