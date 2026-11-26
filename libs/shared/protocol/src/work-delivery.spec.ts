import { describe, expect, it } from 'vitest';
import { DeliveryResultSchema, SendChatMessageCallSchema, GetDeliveryStatusReplySchema } from './work-delivery';
import { WORK_DELIVERY_CONTRACT } from './work-delivery-contract';
import { WORK_DELIVERY_CONTRACT_FIXTURES } from './work-delivery-fixtures';
const requestId = '22222222-2222-4222-8222-222222222222';
const threadRef = { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'work' };
const call = {
  v: 2,
  callId: requestId,
  op: 'sendChatMessage',
  params: { requestId, target: threadRef, text: '  exact\n' },
};
describe('ordinary delivery v2 boundary', () => {
  it('preserves exact text and defaults busy preference to steer', () => {
    expect(SendChatMessageCallSchema.parse(call).params).toEqual({ ...call.params, delivery: 'steer' });
  });
  it('rejects v1, model retry proof and blank or oversized assignments', () => {
    for (const input of [
      { ...call, v: 1 },
      { ...call, params: { ...call.params, retryConfirmation: {} } },
      { ...call, params: { ...call.params, text: '\ufeff' } },
      { ...call, params: { ...call.params, text: 'a'.repeat(65537) } },
    ])
      expect(SendChatMessageCallSchema.safeParse(input).success).toBe(false);
  });
  it('distinguishes accepted handoff from uncertain outcome without proof fields', () => {
    const observation = { requestId, threadRef, deliveryRevision: 1, status: 'submitted' };
    expect(DeliveryResultSchema.parse(observation)).toEqual(observation);
    expect(DeliveryResultSchema.safeParse({ ...observation, receipt: 'confirmed' }).success).toBe(false);
    expect(DeliveryResultSchema.safeParse({ ...observation, status: 'visible' }).success).toBe(false);
    expect(DeliveryResultSchema.parse({ ...observation, status: 'unknown', reason: 'REPLY_LOST' }).status).toBe(
      'unknown',
    );
  });
  it('returns honest absence without an execution guarantee', () => {
    expect(
      GetDeliveryStatusReplySchema.parse({
        v: 2,
        callId: requestId,
        ok: true,
        result: { found: false, requestId, threadRef },
      }).ok,
    ).toBe(true);
  });
  it('publishes only active v2 schema vectors', () => {
    expect(WORK_DELIVERY_CONTRACT.version).toBe(2);
    for (const fixture of WORK_DELIVERY_CONTRACT_FIXTURES) {
      const schema = WORK_DELIVERY_CONTRACT.schemas[fixture.schema as keyof typeof WORK_DELIVERY_CONTRACT.schemas];
      expect(schema.safeParse(fixture.input).success, fixture.name).toBe(fixture.valid);
    }
  });
});
