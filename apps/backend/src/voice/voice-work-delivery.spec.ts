vi.mock('../agui/work-delivery-host', () => ({ WorkDeliveryHost: class {} }));
vi.mock('../agui/work-peer-delivery', () => ({
  WorkPeerDelivery: class {},
  WorkPeerUnsupported: class extends Error {},
  sameWorkTarget: (a: { instanceId: string; threadId: string }, b: { instanceId: string; threadId: string }) =>
    a.instanceId === b.instanceId && a.threadId === b.threadId,
}));
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { VoiceRuntimeLease } from './voice-live.service';
import { VoiceWorkDelivery } from './voice-work-delivery';

describe('voice delivery availability', () => {
  it('returns unavailable before authority reads or enqueue when the host is not ready', async () => {
    const assertAvailable = vi.fn();
    const receiveAndQueue = vi.fn();
    const binding = vi.fn();
    const service = new VoiceWorkDelivery(
      {
        capability: () => ({ state: 'unsupported', reason: 'runtimeUnsupported' }),
        assertAvailable,
      } as unknown as ConstructorParameters<typeof VoiceWorkDelivery>[0],
      { receiveAndQueue } as unknown as ConstructorParameters<typeof VoiceWorkDelivery>[1],
      {} as ConstructorParameters<typeof VoiceWorkDelivery>[2],
      {} as ConstructorParameters<typeof VoiceWorkDelivery>[3],
      { binding } as unknown as ConstructorParameters<typeof VoiceWorkDelivery>[4],
    );
    const callId = randomUUID();
    expect(
      await service.send({} as VoiceRuntimeLease, new AbortController().signal, {
        v: 2,
        callId,
        op: 'sendChatMessage',
        params: {
          requestId: randomUUID(),
          target: { instanceId: randomUUID(), threadId: randomUUID() },
          text: 'Hallo',
          delivery: 'followUp',
        },
      }),
    ).toMatchObject({
      v: 2,
      callId,
      ok: false,
      error: { code: 'INSTANCE_UNAVAILABLE', message: expect.stringContaining('unavailable'), recovery: 'none' },
    });
    expect(assertAvailable).not.toHaveBeenCalled();
    expect(binding).not.toHaveBeenCalled();
    expect(receiveAndQueue).not.toHaveBeenCalled();
  });
});
