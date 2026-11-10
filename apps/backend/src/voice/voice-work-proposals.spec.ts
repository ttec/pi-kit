import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { VoiceRuntimeLease } from './voice-live.service';
import type { VoiceWorkDelivery } from './voice-work-delivery';
import { VoiceWorkProposals } from './voice-work-proposals';

function session() {
  const instanceId = randomUUID();
  const revoke = new Set<() => void>();
  let current = true;
  let selected = { threadRef: { instanceId, threadId: 'original' }, title: 'Original work' };
  const lease: VoiceRuntimeLease = {
    session: { voiceChatRef: { instanceId, voiceChatId: randomUUID() }, sessionId: randomUUID(), generation: 1 },
    surfaceId: randomUUID(),
    principalId: 'owner',
    assertCurrent: () => {
      if (!current) throw new Error('Revoked');
    },
    onRevoke: (callback) => {
      revoke.add(callback);
      return () => {
        revoke.delete(callback);
      };
    },
  };
  const send = vi.fn<VoiceWorkDelivery['send']>();
  const proposals = new VoiceWorkProposals({
    selectedProposalTarget: () => selected,
    send,
  } as unknown as VoiceWorkDelivery);
  return {
    lease,
    proposals,
    send,
    switchTarget: () => {
      selected = { threadRef: { instanceId, threadId: 'other' }, title: 'Other work' };
    },
    revoke: () => {
      current = false;
      revoke.forEach((callback) => callback());
    },
  };
}

describe('desktop approval of voice proposals', () => {
  it('holds one exact proposal, consumes approval before dispatch and fences ambiguous replay', async () => {
    const { proposals, lease, send } = session();
    const text = '  inspect the current failure  ';
    expect(proposals.stage(lease, text)).toBe(true);
    expect(proposals.stage(lease, 'replace the task')).toBe(false);
    const { requestId, target } = proposals.read(lease)!;
    expect(proposals.read(lease)).toMatchObject({ text, target: { title: 'Original work' } });
    expect(send).not.toHaveBeenCalled();

    let settle!: (reply: Awaited<ReturnType<VoiceWorkDelivery['send']>>) => void;
    send.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    const signal = new AbortController().signal;
    const approval = proposals.decide(lease, signal, requestId, 'approve');
    await expect(proposals.decide(lease, signal, requestId, 'approve')).rejects.toThrow('no longer pending');
    expect(send).toHaveBeenCalledExactlyOnceWith(
      lease,
      signal,
      expect.objectContaining({ params: { requestId, target: 'current', text, delivery: 'followUp' } }),
      target.threadRef,
    );
    settle({
      v: 1,
      callId: randomUUID(),
      ok: true,
      result: {
        requestId,
        threadRef: target.threadRef,
        deliveryRevision: 0,
        receipt: 'notConfirmed',
        status: 'unknown',
        reason: 'REPLY_LOST',
        retry: 'blockedUnknown',
      },
    });
    await expect(approval).resolves.toMatchObject({ decision: 'approved' });
    expect(proposals.read(lease)).toBeNull();
    expect(proposals.stage(lease, text)).toBe(false);
  });

  it('discards a changed target, an explicit decline, and a revoked generation without sending', async () => {
    const { proposals, lease, send, switchTarget, revoke } = session();
    const signal = new AbortController().signal;
    expect(proposals.stage(lease, 'first')).toBe(true);
    const original = proposals.read(lease)!;
    switchTarget();
    expect(proposals.read(lease)).toBeNull();
    await expect(proposals.decide(lease, signal, original.requestId, 'approve')).rejects.toThrow();
    expect(proposals.stage(lease, 'second')).toBe(true);
    const next = proposals.read(lease)!;
    await expect(proposals.decide(lease, signal, next.requestId, 'decline')).resolves.toEqual({ decision: 'declined' });
    expect(proposals.stage(lease, 'third')).toBe(true);
    const last = proposals.read(lease)!;
    revoke();
    await expect(proposals.decide(lease, signal, last.requestId, 'approve')).rejects.toThrow('Revoked');
    expect(send).not.toHaveBeenCalled();
  });
});
