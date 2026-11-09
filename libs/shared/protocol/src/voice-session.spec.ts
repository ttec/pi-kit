import { describe, expect, it } from 'vitest';
import { redactSecrets, SECRET_PLACEHOLDER } from './secret-mark';
import {
  VoiceCheckpointSchema,
  VoiceEndSessionReplySchema,
  VoiceFinishSessionReplySchema,
  VoiceHostSessionEventSchema,
  VoicePluginSessionEventSchema,
  VoiceSavePluginStateCallSchema,
  VoiceSavePluginStateReplySchema,
  VoiceSessionActivitySchema,
  VoiceSessionBootstrapSchema,
  VoiceSessionWriteGuardRequestSchema,
  VoiceSessionWriteGuardResultSchema,
  VoiceStartSessionCallSchema,
  VoiceStartSessionReplySchema,
  VoiceSubmitTextCallSchema,
  VoiceSubmitTextReplySchema,
  VoiceTakeoverBindingSchema,
} from './voice-session';

const instanceId = '11111111-1111-4111-8111-111111111111';
const voiceChatRef = { instanceId, voiceChatId: '22222222-2222-4222-8222-222222222222' };
const callId = '33333333-3333-4333-8333-333333333333';
const eventId = '44444444-4444-4444-8444-444444444444';
const session = { voiceChatRef, sessionId: '55555555-5555-4555-8555-555555555555', generation: 2 };
const startId = '66666666-6666-4666-8666-666666666666';
const surfaceId = 'desktop-window';
const time = '2026-11-09T12:00:00.000Z';
const configBinding = { pluginId: 'example-plugin', fixedConfigHash: 'a'.repeat(64) };
const ending = { session, state: 'ending', statusRevision: 4 };
const write = { writeId: eventId, expectedRevision: 0, formatVersion: 3, throughHistorySeq: 0 };
const checkpoint = { ...configBinding, revision: 1, formatVersion: 3, throughHistorySeq: 0, persistedAt: time };
const event = { v: 1, eventId, session, seq: 2 };

describe('voice session ownership contracts', () => {
  it('correlates a takeover to its requesting surface and start and the observed owner', () => {
    const params = { voiceChatRef, startId, surfaceId, takeover: { token: 'fixture-token' } };
    const request = { v: 1, callId, op: 'startSession', params };
    expect(VoiceStartSessionCallSchema.parse(request)).toEqual(request);
    expect(
      VoiceStartSessionCallSchema.safeParse({ ...request, params: { ...params, sessionId: session.sessionId } })
        .success,
    ).toBe(false);
    const binding = { startId, surfaceId, session, statusRevision: 3, expiresAt: time };
    expect(VoiceTakeoverBindingSchema.parse(binding)).toEqual(binding);
    expect(VoiceTakeoverBindingSchema.safeParse({ ...binding, statusRevision: undefined }).success).toBe(false);
    expect(VoiceTakeoverBindingSchema.safeParse({ ...binding, surfaceId: undefined }).success).toBe(false);
  });

  it('returns a redacted takeover challenge only on an observed start conflict', () => {
    const current = { ...ending, state: 'connected' };
    const error = {
      code: 'SESSION_CONFLICT',
      message: 'Confirm takeover.',
      recovery: 'refreshSession',
      context: { kind: 'sessionConflict', current, takeover: { token: 'fixture-token', expiresAt: time } },
    };
    const reply = { v: 1, callId, ok: false, error };
    expect(VoiceStartSessionReplySchema.parse(reply)).toEqual(reply);
    expect(redactSecrets(VoiceStartSessionReplySchema, reply)).toEqual(SECRET_PLACEHOLDER);
    expect(VoiceStartSessionReplySchema.safeParse({ ...reply, error: { ...error, context: undefined } }).success).toBe(
      false,
    );
    expect(
      VoiceStartSessionReplySchema.safeParse({
        ...reply,
        error: { ...error, context: { kind: 'sessionConflict', takeover: error.context.takeover } },
      }).success,
    ).toBe(false);
    for (const schema of [
      VoiceSubmitTextReplySchema,
      VoiceSavePluginStateReplySchema,
      VoiceEndSessionReplySchema,
      VoiceFinishSessionReplySchema,
    ]) {
      expect(schema.safeParse(reply).success).toBe(false);
    }
    expect(
      VoiceHostSessionEventSchema.safeParse({
        ...event,
        type: 'sessionStatus',
        payload: { state: 'ending', statusRevision: 4, error },
      }).success,
    ).toBe(false);
    expect(
      VoicePluginSessionEventSchema.safeParse({
        ...event,
        type: 'pluginFailed',
        payload: { error },
      }).success,
    ).toBe(false);
  });

  it('accepts a revision conflict context on checkpoint writes only', () => {
    const reply = {
      v: 1,
      callId,
      ok: false,
      error: {
        code: 'REVISION_CONFLICT',
        message: 'Checkpoint changed.',
        recovery: 'none',
        context: { kind: 'revisionConflict', currentRevision: 1 },
      },
    };
    expect(VoiceSavePluginStateReplySchema.parse(reply)).toEqual(reply);
    for (const schema of [
      VoiceStartSessionReplySchema,
      VoiceSubmitTextReplySchema,
      VoiceEndSessionReplySchema,
      VoiceFinishSessionReplySchema,
    ]) {
      expect(schema.safeParse(reply).success).toBe(false);
    }
  });

  it('keeps reserved replacement starts and ending results distinct from live ownership', () => {
    const base = { v: 1, callId, ok: true };
    expect(
      VoiceStartSessionReplySchema.safeParse({ ...base, result: { kind: 'reserved', startId, status: ending } })
        .success,
    ).toBe(true);
    expect(
      VoiceStartSessionReplySchema.safeParse({
        ...base,
        result: { kind: 'reserved', startId, status: { ...ending, state: 'connected' } },
      }).success,
    ).toBe(false);
    expect(VoiceEndSessionReplySchema.safeParse({ ...base, result: { endId: eventId, status: ending } }).success).toBe(
      false,
    );
    expect(
      VoiceEndSessionReplySchema.safeParse({
        ...base,
        result: { endId: eventId, status: ending, endingDeadline: time },
      }).success,
    ).toBe(true);
  });

  it('carries category-specific bindings and denies active-only writes in ending', () => {
    expect(VoiceSessionWriteGuardRequestSchema.safeParse({ category: 'newInput', session, surfaceId }).success).toBe(
      true,
    );
    expect(
      VoiceSessionWriteGuardRequestSchema.safeParse({ category: 'finalTranscript', session, ...configBinding }).success,
    ).toBe(false);
    expect(
      VoiceSessionWriteGuardRequestSchema.safeParse({
        category: 'finalTranscript',
        session,
        ...configBinding,
        utteranceId: eventId,
      }).success,
    ).toBe(true);
    expect(
      VoiceSessionWriteGuardResultSchema.safeParse({
        allowed: true,
        category: 'newWork',
        state: 'ending',
        endingDeadline: time,
      }).success,
    ).toBe(false);
    expect(
      VoiceSessionWriteGuardResultSchema.safeParse({
        allowed: true,
        category: 'checkpoint',
        state: 'ending',
        endingDeadline: time,
      }).success,
    ).toBe(true);
    expect(
      VoiceSessionWriteGuardResultSchema.safeParse({ allowed: true, category: 'finish', state: 'connected' }).success,
    ).toBe(false);
  });

  it('keeps audio health, control liveness and conversation activity separate', () => {
    const activity = {
      audioHealth: { state: 'healthy', lastFrameAt: time },
      conversation: { lastActivityAt: time, countdownDeadline: time },
      control: { lastHeartbeatAt: time },
    };
    expect(VoiceSessionActivitySchema.parse(activity)).toEqual(activity);
    expect(
      VoiceSessionActivitySchema.safeParse({
        ...activity,
        conversation: { lastFrameAt: time },
      }).success,
    ).toBe(false);
  });
});

describe('voice input and confirmed checkpoint contracts', () => {
  it('uses a UTF-8 text limit, preserves exact text, and rejects whitespace-only submission', () => {
    const call = { v: 1, callId, op: 'submitText', params: { inputId: eventId, text: '  Keep this text.\n' } };
    expect(VoiceSubmitTextCallSchema.parse(call)).toEqual(call);
    for (const text of [' \r\n ', '😀'.repeat(16_384) + 'a', '\ud800']) {
      expect(VoiceSubmitTextCallSchema.safeParse({ ...call, params: { ...call.params, text } }).success).toBe(false);
    }
    expect(
      VoiceSubmitTextCallSchema.safeParse({ ...call, params: { ...call.params, text: '😀'.repeat(16_384) } }).success,
    ).toBe(true);
    // Escaping can consume the envelope budget even when the text itself fits.
    expect(
      VoiceSubmitTextCallSchema.safeParse({ ...call, params: { ...call.params, text: '\u0000'.repeat(24_000) } })
        .success,
    ).toBe(false);
  });

  it('requires the correlated input ID only for user transcript echoes', () => {
    const payload = {
      utteranceId: eventId,
      revision: 1,
      role: 'user',
      text: '  exact  ',
      phase: 'final',
      inputId: startId,
    };
    const update = { ...event, type: 'transcriptUpdated', payload };
    expect(VoicePluginSessionEventSchema.parse(update)).toEqual(update);
    expect(
      VoicePluginSessionEventSchema.safeParse({ ...update, payload: { ...payload, role: 'assistant' } }).success,
    ).toBe(false);
    expect(VoicePluginSessionEventSchema.safeParse({ ...update, seq: 0 }).success).toBe(false);
    expect(VoicePluginSessionEventSchema.safeParse({ ...update, payload: { ...payload, revision: 0 } }).success).toBe(
      false,
    );
  });

  it('accepts a full 4 MiB state independently of its envelope and rejects malformed state without throwing', () => {
    const state = { text: 'a'.repeat(4 * 1024 * 1024 - '{"text":""}'.length) };
    const call = { v: 1, callId, op: 'savePluginState', params: { ...write, state } };
    expect(VoiceSavePluginStateCallSchema.safeParse(call).success).toBe(true);
    expect(VoiceCheckpointSchema.safeParse({ ...checkpoint, state }).success).toBe(true);
    expect(VoiceCheckpointSchema.safeParse({ ...checkpoint, state, revision: 0 }).success).toBe(false);
    const cycle: Record<string, unknown> = {};
    cycle['cycle'] = cycle;
    const proto: unknown = JSON.parse('{"nested":{"__proto__":42}}');
    let deep: unknown = {};
    for (let depth = 0; depth < 10_000; depth++) deep = { nested: deep };
    for (const invalid of [{ text: state.text + 'a' }, cycle, proto, deep, [], null]) {
      expect(VoiceSavePluginStateCallSchema.safeParse({ ...call, params: { ...write, state: invalid } }).success).toBe(
        false,
      );
      expect(VoiceCheckpointSchema.safeParse({ ...checkpoint, state: invalid }).success).toBe(false);
    }
  });

  it('keeps the internal bootstrap history and checkpoint separate from its control budget', () => {
    const state = { text: 'a'.repeat(4 * 1024 * 1024 - '{"text":""}'.length) };
    const historySnapshot = {
      chatRef: { type: 'voice', ...voiceChatRef },
      snapshotId: 'voice-history',
      items: [1, 2, 3].map((id) => ({
        id: `message-${id}`,
        sourceEntryId: `entry-${id}`,
        type: 'message',
        role: 'user',
        text: 'b'.repeat(64 * 1024),
      })),
    };
    const bootstrap = {
      session,
      effectiveConfig: { profileId: 'example-profile', fixedConfig: {}, mutableConfig: {} },
      configRevision: 1,
      state: { ...checkpoint, state },
      historyHeadSeq: 3,
      historySnapshot,
    };
    expect(VoiceSessionBootstrapSchema.safeParse(bootstrap).success).toBe(true);

    const configWithEmptyText = { ...bootstrap.effectiveConfig, mutableConfig: { text: '' } };
    const text = 'c'.repeat(128 * 1024 - JSON.stringify(configWithEmptyText).length);
    const fullConfig = { ...configWithEmptyText, mutableConfig: { text } };
    expect(VoiceSessionBootstrapSchema.safeParse({ ...bootstrap, effectiveConfig: fullConfig }).success).toBe(false);
  });

  it('reports only the durable state revision and history prefix at flush completion', () => {
    const base = {
      v: 1,
      callId,
      ok: true,
      result: { endId: eventId, persistedStateRevision: 1, persistedHistorySeq: 2 },
    };
    for (const outcome of ['saved', 'timedOut', 'failed']) {
      expect(VoiceFinishSessionReplySchema.safeParse({ ...base, result: { ...base.result, outcome } }).success).toBe(
        true,
      );
    }
    expect(
      VoiceFinishSessionReplySchema.safeParse({
        ...base,
        result: { ...base.result, outcome: 'saved', throughHistorySeq: 3 },
      }).success,
    ).toBe(false);
  });
});
