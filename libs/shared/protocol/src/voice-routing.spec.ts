import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CreateWorkChatCallSchema,
  CreateWorkChatParamsSchema,
  FindChatsCallSchema,
  FindChatsReplySchema,
  OpenWorkbenchRequestSchema,
  SetCurrentChatCallSchema,
  VoiceWorkAssignmentSchema,
} from './voice-routing';
import { VOICE_ROUTING_HANDOFF_TEXT_FIXTURES } from './voice-routing-fixtures';

const instanceId = '11111111-1111-4111-8111-111111111111';
const remoteId = '22222222-2222-4222-8222-222222222222';
const callId = '33333333-3333-4333-8333-333333333333';
const requestId = '44444444-4444-4444-8444-444444444444';
const voiceChatId = '55555555-5555-4555-8555-555555555555';
const projectRef = { instanceId, cwd: 'C:\\Users\\owner\\project' };
const threadRef = { instanceId, threadId: 'work-1' };
const findChats = { v: 1, op: 'findChats', callId };

describe('voice work routing boundaries', () => {
  it('normalizes discovery and preserves the stored project path', () => {
    expect(FindChatsCallSchema.parse({ ...findChats, params: { query: '  E\u0301.* ', projectRef } }).params).toEqual({
      query: 'É.*',
      projectRef,
      scope: 'project',
    });
    expect(
      FindChatsCallSchema.safeParse({ ...findChats, params: { instanceId: remoteId, scope: 'allProjects' } }).success,
    ).toBe(true);
    for (const params of [
      { instanceId: remoteId, projectRef },
      { scope: 'allProjects', projectRef },
      { query: ' \t ' },
      { query: '😀'.repeat(513) },
      { query: '\ud800' },
      { cursor: '€'.repeat(1400) },
      { surfaceId: 'forged' },
      { pageSize: 50 },
    ])
      expect(FindChatsCallSchema.safeParse({ ...findChats, params }).success).toBe(false);
    expect(FindChatsCallSchema.safeParse({ ...findChats, v: 2, params: {} }).success).toBe(false);
  });

  it('rejects empty pages with continuation and requires the correlated call envelope', () => {
    const reply = { v: 1, callId, ok: true, result: { items: [] } };
    expect(FindChatsReplySchema.safeParse(reply).success).toBe(true);
    expect(FindChatsReplySchema.safeParse({ ...reply, callId: 'not-a-uuid' }).success).toBe(false);
    expect(FindChatsReplySchema.safeParse({ ...reply, result: { items: [], nextCursor: 'opaque' } }).success).toBe(
      false,
    );
  });

  it('accepts only work selection and separates creation replay identity from reply correlation', () => {
    const select = { v: 1, callId, op: 'setCurrentChat' };
    expect(SetCurrentChatCallSchema.safeParse({ ...select, params: { threadRef } }).success).toBe(true);
    expect(
      SetCurrentChatCallSchema.safeParse({ ...select, params: { threadRef: { instanceId, voiceChatId } } }).success,
    ).toBe(false);
    const create = { v: 1, callId, op: 'createWorkChat', params: { projectRef, requestId, title: '  Planned  ' } };
    expect(CreateWorkChatCallSchema.parse(create).params.title).toBe('Planned');
    expect(
      CreateWorkChatCallSchema.safeParse({ ...create, params: { ...create.params, requestId: 'not-a-uuid' } }).success,
    ).toBe(false);
  });

  it('opens a workbench using only the exact owner and thread reference', () => {
    expect(OpenWorkbenchRequestSchema.parse(threadRef)).toEqual(threadRef);
    for (const extra of [
      { url: 'https://example.test/' },
      { token: 'opaque' },
      { principalId: 'claimed' },
      { cwd: '/tmp' },
    ]) {
      expect(OpenWorkbenchRequestSchema.safeParse({ ...threadRef, ...extra }).success).toBe(false);
    }
  });

  it('bounds creation titles after trimming in the normalized output', () => {
    const canonical = 'A'.repeat(200);
    expect(CreateWorkChatParamsSchema.parse({ projectRef, requestId, title: ` ${canonical} ` }).title).toBe(canonical);
    const input = z.toJSONSchema(CreateWorkChatParamsSchema, { io: 'input' });
    const output = z.toJSONSchema(CreateWorkChatParamsSchema, { io: 'output' });
    expect(input).toMatchObject({ $defs: { CreateWorkChatParams: { properties: { title: { type: 'string' } } } } });
    expect(input).not.toHaveProperty('$defs.CreateWorkChatParams.properties.title.maxLength');
    expect(input).not.toHaveProperty('$defs.CreateWorkChatParams.properties.title.minLength');
    expect(output).toMatchObject({
      $defs: { CreateWorkChatParams: { properties: { title: { type: 'string', minLength: 1, maxLength: 200 } } } },
    });
  });
});

describe('published assignment handoff text vectors', () => {
  for (const { name, assignment, unit, repeatCount, expected } of VOICE_ROUTING_HANDOFF_TEXT_FIXTURES) {
    it(name, () => {
      const text = unit.repeat(repeatCount);
      const result = VoiceWorkAssignmentSchema.safeParse({
        ...assignment,
        lastHandoff: { ...assignment.lastHandoff, text },
      });
      if (expected === 'reject') expect(result.success).toBe(false);
      else expect(result).toMatchObject({ success: true, data: { lastHandoff: { text } } });
    });
  }
});
