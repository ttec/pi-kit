import { describe, expect, it } from 'vitest';
import { VoiceProfileHostMessageSchema, VoiceProfileSidecarMessageSchema } from './voice-profile-transport';
import { WorkDeliveryPeerRequestSchema, WorkDeliveryRunSchema } from './work-delivery-rest';
const id = '22222222-2222-4222-8222-222222222222';
const threadRef = { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'origin' };
describe('coordinated handoff boundary versions', () => {
  it('requires profile v2 and exposes submitted with optional request correlation', () => {
    const message = {
      v: 2,
      kind: 'workActionReply',
      callId: id,
      result: { status: 'submitted', requestId: id, threadRef },
    };
    expect(VoiceProfileHostMessageSchema.parse(message)).toEqual(message);
    expect(VoiceProfileHostMessageSchema.safeParse({ ...message, v: 1 }).success).toBe(false);
    expect(
      VoiceProfileHostMessageSchema.safeParse({ ...message, result: { ...message.result, status: 'delivered' } })
        .success,
    ).toBe(false);
  });
  it('retains exact feedback origin and request ID without requiring association on unrelated feedback', () => {
    const feedback = { status: 'completed', threadRef, requestId: id, title: 'Origin', summary: 'Done.' };
    const message = {
      v: 2,
      kind: 'workEvent',
      context: [],
      event: { eventId: id, sequence: 1, feedback, requestId: id, accepted: false, presented: false },
    };
    expect(VoiceProfileHostMessageSchema.parse(message)).toEqual(message);
    expect(
      VoiceProfileSidecarMessageSchema.safeParse({
        v: 1,
        kind: 'workEvents',
        callId: id,
        request: { op: 'activeTarget' },
      }).success,
    ).toBe(false);
  });
  it('rejects old peer mutations and unversioned REST run bodies', () => {
    const peer = {
      v: 1,
      callId: id,
      deadline: Date.now() + 1000,
      command: { op: 'send', threadRef, requestId: id, actor: 'a'.repeat(64), text: 'Do work', delivery: 'steer' },
      proof: 'a'.repeat(32),
    };
    expect(WorkDeliveryPeerRequestSchema.safeParse(peer).success).toBe(false);
    expect(WorkDeliveryPeerRequestSchema.safeParse({ ...peer, v: 2 }).success).toBe(true);
    const run = {
      runId: id,
      intake: {
        requestId: id,
        threadRef,
        text: 'Do work',
        images: [],
        fileRefs: [],
        chips: [],
        options: { delivery: 'steer' },
      },
    };
    expect(WorkDeliveryRunSchema.safeParse(run).success).toBe(false);
    expect(WorkDeliveryRunSchema.safeParse({ ...run, v: 2 }).success).toBe(true);
  });
});
