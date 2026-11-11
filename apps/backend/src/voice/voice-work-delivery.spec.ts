import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { VoiceRuntimeLease } from './voice-live.service';
import { VoiceWorkDelivery } from './voice-work-delivery';

describe('voice delivery availability', () => {
  it('returns a definitive setup error before authority reads or enqueue when the register is not configured', async () => {
    const assertAvailable = vi.fn();
    const receiveAndQueue = vi.fn();
    const binding = vi.fn();
    const service = new VoiceWorkDelivery(
      {
        capability: () => ({ state: 'unsupported', reason: 'notConfigured' }),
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
        v: 1,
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
      v: 1,
      callId,
      ok: false,
      error: { code: 'INSTANCE_UNAVAILABLE', message: expect.stringContaining('not configured'), recovery: 'none' },
    });
    expect(assertAvailable).not.toHaveBeenCalled();
    expect(binding).not.toHaveBeenCalled();
    expect(receiveAndQueue).not.toHaveBeenCalled();
  });
});
