import { VOICE_CONTRACT_HASHES, type DeliveryResult } from '@pi-kit/protocol';
import { retryComposerDelivery } from './work-delivery-transport';

it('uses one confirmation for the original delivery and only observes a lost retry response', async () => {
  const instanceId = '11111111-1111-4111-8111-111111111111';
  const requestId = '22222222-2222-4222-8222-222222222222';
  const threadRef = { instanceId, threadId: 'work-thread' };
  const identity = { requestId, threadRef };
  const failed = {
    ...identity,
    deliveryRevision: 2,
    status: 'failed',
    receipt: 'confirmed',
    receiptAt: '2026-01-01T00:00:00.000Z',
    reason: 'REJECTED',
    retry: 'sameIdAfterConfirmation',
  } satisfies DeliveryResult;
  const contract = VOICE_CONTRACT_HASHES.find(({ name }) => name === 'C-D')!;
  const confirmation = {
    ...identity,
    expectedDeliveryRevision: 2,
    confirmationId: '33333333-3333-4333-8333-333333333333',
    previousAttemptId: '44444444-4444-4444-8444-444444444444',
  };
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    switch (path) {
      case '/api/instance':
        return Response.json({
          instanceId,
          name: 'Desktop',
          protocolVersion: 1,
          workDelivery: { state: 'ready', version: 1, sha256: contract.sha256, operations: ['status', 'confirmation'] },
        });
      case '/api/work-delivery/confirmation':
        expect(body).toEqual({ ...identity, expectedDeliveryRevision: 2 });
        return Response.json({ ...confirmation, expiresAt: new Date(Date.now() + 30_000).toISOString() });
      case '/api/work-delivery/retry':
        expect(body).toEqual(confirmation);
        throw new Error('Reply lost');
      case '/api/work-delivery/status':
        expect(body).toEqual(identity);
        return Response.json({ found: true, delivery: { ...failed, deliveryRevision: 3 } });
      default:
        throw new Error(`Unexpected request to ${path}`);
    }
  });
  expect(await retryComposerDelivery({ fetch }, failed, false, () => true)).toMatchObject({ deliveryRevision: 3 });
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    '/api/instance',
    '/api/work-delivery/confirmation',
    '/api/work-delivery/retry',
    '/api/work-delivery/status',
  ]);
});
