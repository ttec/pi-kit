import { expect, it, vi } from 'vitest';
import { VOICE_CONTRACT_HASHES, type DeliveryResult } from '@pi-kit/protocol';
import { ComposerDeliveryAttempt, resendComposerDelivery, composerDeliveryMode } from './work-delivery-transport';
const requestId = '22222222-2222-4222-8222-222222222222';
const threadRef = { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'work' };
const contract = VOICE_CONTRACT_HASHES.find((entry) => entry.name === 'C-D')!;
const unknown: DeliveryResult = { requestId, threadRef, deliveryRevision: 1, status: 'unknown', reason: 'REPLY_LOST' };
const environment = (version: number = 2) => ({
  instanceId: threadRef.instanceId,
  name: 'Desktop',
  protocolVersion: 1,
  workDelivery: { state: 'ready', version, sha256: contract.sha256, operations: ['run', 'status', 'resend'] },
});
it('uses one explicit same-ID resend and only observes a lost response', async () => {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/instance') return Response.json(environment());
    expect(JSON.parse(init!.body as string)).toEqual({ requestId, threadRef });
    if (path === '/api/work-delivery/resend') throw new Error('reply lost');
    return Response.json({ found: true, delivery: unknown });
  });
  expect(await resendComposerDelivery({ fetch }, unknown, false, () => true)).toEqual(unknown);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    '/api/instance',
    '/api/work-delivery/resend',
    '/api/work-delivery/status',
  ]);
});
it('never falls back to a mutation route for a v1-only owner', async () => {
  const fetch = vi.fn(async () => Response.json(environment(1)));
  expect(await composerDeliveryMode({ fetch }, threadRef.instanceId, false)).toBe('unavailable');
  expect(await resendComposerDelivery({ fetch }, unknown, false, () => true)).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
});
it('posts an intentional run once and reconnects by status without redispatch', async () => {
  const fetch = vi.fn(async (path: string) =>
    path.endsWith('/status') ? Response.json({ found: true, delivery: unknown }) : new Response(null),
  );
  const attempt = new ComposerDeliveryAttempt(
    { fetch },
    {
      v: 2,
      runId: requestId,
      intake: {
        requestId,
        threadRef,
        text: 'exact',
        images: [],
        fileRefs: [],
        chips: [],
        options: { delivery: 'steer' },
      },
    },
  );
  await attempt.post();
  expect(await attempt.observe()).toEqual(unknown);
  await expect(attempt.post()).rejects.toThrow('already been attempted');
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/work-delivery/run', '/api/work-delivery/status']);
});
