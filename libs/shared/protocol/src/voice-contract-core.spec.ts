import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ChatRefSchema,
  DeliveryStatusSchema,
  SessionRefSchema,
  SessionStatusViewSchema,
  VoiceApiErrorSchema,
  VoiceCapabilitiesSchema,
  VoiceChatRefSchema,
  VoiceDateTimeSchema,
  voiceCallSchema,
  voiceReplySchema,
} from './voice-contract-core';

const instanceId = '11111111-1111-4111-8111-111111111111';
const voiceChatId = '22222222-2222-4222-8222-222222222222';
const callId = '33333333-3333-4333-8333-333333333333';
const voiceChatRef = { instanceId, voiceChatId };
const session = { voiceChatRef, sessionId: callId, generation: 1 };
const current = { session, state: 'connected', statusRevision: 0 };

describe('voice contract identities', () => {
  it('exports offset-capable timestamp inputs and UTC-only outputs', () => {
    const input = z.toJSONSchema(VoiceDateTimeSchema, { io: 'input' });
    const output = z.toJSONSchema(VoiceDateTimeSchema, { io: 'output' });
    expect(input.$ref).toBe('#/$defs/VoiceDateTimeInput');
    expect(output.$ref).toBe('#/$defs/VoiceDateTimeOutput');
    const inputPattern = input.$defs?.['VoiceDateTimeInput']?.pattern;
    const outputPattern = output.$defs?.['VoiceDateTimeOutput']?.pattern;
    expect(inputPattern).toBeTypeOf('string');
    expect(outputPattern).toBeTypeOf('string');
    expect(new RegExp(inputPattern!).test('2026-11-09T12:00:00+01:00')).toBe(true);
    expect(new RegExp(outputPattern!).test('2026-11-09T12:00:00+01:00')).toBe(false);
    expect(new RegExp(outputPattern!).test('2026-11-09T11:00:00.0001Z')).toBe(true);
  });
  it('keeps owner identity and accepts only the fields belonging to each chat type', () => {
    expect(VoiceChatRefSchema.parse(voiceChatRef)).toEqual(voiceChatRef);
    expect(ChatRefSchema.parse({ type: 'voice', ...voiceChatRef })).toEqual({ type: 'voice', ...voiceChatRef });
    expect(ChatRefSchema.parse({ type: 'work', instanceId, threadId: 'imported-thread' })).toEqual({
      type: 'work',
      instanceId,
      threadId: 'imported-thread',
    });
    for (const value of [
      { type: 'work', instanceId, threadId: 'a', voiceChatId },
      { type: 'voice', ...voiceChatRef, threadId: 'a' },
      { type: 'work', instanceId, threadId: 'a', cwd: '/private' },
      { type: 'voice', instanceId, voiceChatId: 'not-a-uuid' },
      { type: 'work', instanceId: 'a display name', threadId: 'a' },
    ])
      expect(ChatRefSchema.safeParse(value).success).toBe(false);
  });

  it('bounds IDs by UTF-8 bytes, not JavaScript string length', () => {
    const ref = { type: 'work', instanceId, threadId: '😀'.repeat(64) };
    expect(ChatRefSchema.safeParse(ref).success).toBe(true);
    expect(ChatRefSchema.safeParse({ ...ref, threadId: ref.threadId + 'a' }).success).toBe(false);
    expect(ChatRefSchema.safeParse({ ...ref, threadId: '' }).success).toBe(false);
  });

  it('uses positive safe generations and exposes no session authority in the status view', () => {
    expect(SessionRefSchema.parse(session)).toEqual(session);
    expect(SessionStatusViewSchema.parse(current)).toEqual(current);
    for (const generation of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(SessionRefSchema.safeParse({ ...session, generation }).success).toBe(false);
    expect(SessionStatusViewSchema.safeParse({ ...current, audioGrant: 'not-public' }).success).toBe(false);
    expect(SessionStatusViewSchema.safeParse({ ...current, statusRevision: -1 }).success).toBe(false);
    expect(DeliveryStatusSchema.options).toEqual(['queued', 'visible', 'failed', 'unknown']);
    expect(DeliveryStatusSchema.safeParse('received').success).toBe(false);
  });
});

describe('voice calls and typed replies', () => {
  const call = voiceCallSchema('getChatStatus', z.object({ chatRef: ChatRefSchema }).strict());
  const reply = voiceReplySchema(z.object({ ready: z.boolean() }).strict(), VoiceApiErrorSchema);

  it('correlates an exact v1 operation and rejects versions, extra fields and spoofed context', () => {
    const input = { v: 1, callId, op: 'getChatStatus', params: { chatRef: { type: 'voice', ...voiceChatRef } } };
    expect(call.parse(input)).toEqual(input);
    for (const value of [
      { ...input, v: 2 },
      { ...input, op: 'readFile' },
      { ...input, callId: 'not-a-uuid' },
      { ...input, session },
      { ...input, params: { ...input.params, principal: 'admin' } },
    ])
      expect(call.safeParse(value).success).toBe(false);
  });

  it('keeps HTTP Problem outside the typed reply and never mixes success and failure', () => {
    const failure = {
      v: 1,
      callId,
      ok: false,
      error: { code: 'ACCESS_DENIED', message: 'Access denied', recovery: 'none' },
    };
    expect(reply.parse(failure)).toEqual(failure);
    expect(reply.parse({ v: 1, callId, ok: true, result: { ready: true } })).toEqual({
      v: 1,
      callId,
      ok: true,
      result: { ready: true },
    });
    for (const value of [
      { statusCode: 401, message: 'Unauthorized' },
      { ...failure, result: { ready: false } },
      { ...failure, error: { statusCode: 403, message: 'Forbidden' } },
      { v: 1, callId, ok: true, result: { ready: true, secret: 'not-an-output' } },
    ])
      expect(reply.safeParse(value).success).toBe(false);
  });

  it('permits only the context belonging to a session or revision conflict', () => {
    expect(
      VoiceApiErrorSchema.safeParse({
        code: 'SESSION_CONFLICT',
        message: 'Already active',
        recovery: 'refreshSession',
        context: { kind: 'sessionConflict', current },
      }).success,
    ).toBe(true);
    expect(
      VoiceApiErrorSchema.safeParse({
        code: 'REVISION_CONFLICT',
        message: 'Changed',
        recovery: 'none',
        context: { kind: 'revisionConflict', currentRevision: 2 },
      }).success,
    ).toBe(true);
    for (const value of [
      {
        code: 'HISTORY_CHANGED',
        message: 'Changed',
        recovery: 'restartHistory',
        context: { kind: 'sessionConflict', current },
      },
      {
        code: 'SESSION_CONFLICT',
        message: 'Changed',
        recovery: 'none',
        context: { kind: 'revisionConflict', currentRevision: 1 },
      },
      {
        code: 'REVISION_CONFLICT',
        message: 'Changed',
        recovery: 'none',
        context: { kind: 'revisionConflict', currentRevision: -1 },
      },
      { code: 'HISTORY_CHANGED', message: 'Changed', recovery: 'retryRead' },
      { code: 'ARBITRARY_ERROR', message: 'Changed', recovery: 'none' },
    ])
      expect(VoiceApiErrorSchema.safeParse(value).success).toBe(false);
  });
});

describe('read-only capability evidence', () => {
  const capabilities = {
    ownerInstanceId: instanceId,
    contracts: [
      { name: 'C-0', version: 1, sha256: 'a'.repeat(64) },
      { name: 'C-H', version: 1, sha256: 'b'.repeat(64) },
    ],
    operations: [{ op: 'getChatHistory', versions: [1] }],
    historySources: ['work'],
  };

  it('names the actual owner, schema versions and enabled sources without granting authority', () => {
    expect(VoiceCapabilitiesSchema.parse(capabilities)).toEqual(capabilities);
    expect(VoiceCapabilitiesSchema.safeParse({ ...capabilities, authenticated: true }).success).toBe(false);
    expect(VoiceCapabilitiesSchema.safeParse({ ...capabilities, protocolVersion: 1 }).success).toBe(false);
    expect(VoiceCapabilitiesSchema.safeParse({ ...capabilities, ownerInstanceId: 'server-name' }).success).toBe(false);
  });

  it('rejects contradictory duplicate evidence and malformed versions or hashes', () => {
    for (const value of [
      { ...capabilities, contracts: [capabilities.contracts[0], capabilities.contracts[0]] },
      { ...capabilities, operations: [capabilities.operations[0], capabilities.operations[0]] },
      { ...capabilities, operations: [{ op: 'getChatHistory', versions: [1, 1] }] },
      { ...capabilities, operations: [{ op: 'getChatHistory', versions: [0] }] },
      { ...capabilities, contracts: [{ name: 'C-H', version: 1, sha256: 'unverified' }] },
      { ...capabilities, historySources: ['work', 'work'] },
    ])
      expect(VoiceCapabilitiesSchema.safeParse(value).success).toBe(false);
  });
});
