const requestId = '22222222-2222-4222-8222-222222222222';
const callId = '33333333-3333-4333-8333-333333333333';
const threadRef = { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'work' };
const call = { v: 2, callId, op: 'sendChatMessage', params: { requestId, target: threadRef, text: '  Exact text.\n' } };
const observation = { requestId, threadRef, deliveryRevision: 1, status: 'submitted' };
export const WORK_DELIVERY_CONTRACT_FIXTURES = [
  {
    name: 'deliveryV2Send',
    schema: 'SendChatMessageCall',
    valid: true,
    input: call,
    expected: { ...call, params: { ...call.params, delivery: 'steer' } },
  },
  { name: 'deliveryV1Unsupported', schema: 'SendChatMessageCall', valid: false, input: { ...call, v: 1 } },
  { name: 'deliverySubmitted', schema: 'DeliveryResult', valid: true, input: observation, expected: observation },
  {
    name: 'deliveryNoReceiptProof',
    schema: 'DeliveryResult',
    valid: false,
    input: { ...observation, receipt: 'confirmed' },
  },
  {
    name: 'deliveryUnknown',
    schema: 'DeliveryResult',
    valid: true,
    input: { ...observation, status: 'unknown', reason: 'REPLY_LOST' },
    expected: { ...observation, status: 'unknown', reason: 'REPLY_LOST' },
  },
  {
    name: 'deliveryStatusAbsent',
    schema: 'GetDeliveryStatusResult',
    valid: true,
    input: { found: false, requestId, threadRef },
    expected: { found: false, requestId, threadRef },
  },
  {
    name: 'deliveryBlankRejected',
    schema: 'SendChatMessageCall',
    valid: false,
    input: { ...call, params: { ...call.params, text: '\ufeff' } },
  },
];
