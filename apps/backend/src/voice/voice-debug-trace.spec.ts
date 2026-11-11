import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { VoiceDebugTrace, projectVoiceDebugDispatch, projectVoiceDebugPluginStep, projectVoiceDebugReply } from './voice-debug-trace';

const chat = { instanceId: randomUUID(), voiceChatId: randomUUID() };
const scope = () => ({ runId: randomUUID(), surfaceId: randomUUID(), sessionId: randomUUID(), voiceChatRef: chat });
const turn = { source: 'microphone' as const, id: randomUUID() };

it('records only allowlisted outward fields, with no secrets in payloads or replies', () => {
  const secret = 'custom-known-credential';
  const targetRef = { instanceId: chat.instanceId, threadId: 'verified-thread' };
  const redact = { secrets: [secret] };
  const dispatch = projectVoiceDebugDispatch(
    {
      name: 'sendWorkMessage',
      evidence: 'Send this to the worker',
      targetRef,
      text: `Create a note with ${secret}`,
      credential: 'unlisted',
      context: { system: 'never expose' },
    },
    redact,
    'Verified thread',
  );
  expect(dispatch).toEqual({
    stage: 'dispatch',
    action: 'sendWorkMessage',
    targetName: 'Verified thread',
    args: {
      evidence: 'Send this to the worker',
      targetRef,
      text: 'Create a note with [redacted]',
    },
  });
  const reply = projectVoiceDebugReply(
    {
      status: 'queued',
      message: 'Authorization: hidden-value',
      threadRef: targetRef,
      threadTitle: 'Verified thread',
      error: { code: 'TEST_REASON', message: 'raw provider body' },
    },
    redact,
  );
  expect(reply).toEqual({
    stage: 'reply',
    status: 'queued',
    reason: 'TEST_REASON',
    result: '[redacted]',
    targetRef,
    targetName: 'Verified thread',
    json: JSON.stringify({
      status: 'queued', message: '[redacted]', threadRef: targetRef, threadTitle: 'Verified thread',
      error: { code: 'TEST_REASON' },
    }),
  });
});

it('projects model arguments and tool results as bounded JSON with credentials redacted', () => {
  const payload = { stage: 'modelCall' as const, call: 1, tool: 'sendWorkMessage' };
  const result = projectVoiceDebugPluginStep({
    ...payload,
    json: JSON.stringify({ thread: 'Sprachtest', text: 'Use private-value', options: { apiKey: 'hidden' } }),
  }, { secrets: ['private-value'] });
  expect(result).toEqual({
    ...payload,
    json: JSON.stringify({ thread: 'Sprachtest', text: 'Use [redacted]', options: { apiKey: '[redacted]' } }),
  });
  expect(projectVoiceDebugPluginStep({ ...payload, json: '{"token":' }, {})).toEqual({
    ...payload, omitted: 'invalidJson',
  });
});

it('keeps only bounded per-turn data visible to its exact run and owning surface', () => {
  let now = 0;
  const traces = new VoiceDebugTrace(() => now);
  const own = scope();
  expect(traces.begin()).toBeUndefined();
  const active = traces.begin(own)!;
  active.link(turn, 'stored-user-message');
  active.add(turn, { stage: 'selection', decision: 'emitted', tool: 'resolveWorkRequest' });
  active.add(turn, { stage: 'noDispatch', reason: 'selectorDeclined' });
  for (let count = 0; count < 20; count++) active.add(turn, { stage: 'reply', status: `fixture-${count}` });
  active.finish();
  active.add(turn, { stage: 'reply', status: 'late' });
  expect(traces.history({ ...own, runId: randomUUID() })).toEqual([]);
  expect(traces.history({ ...own, surfaceId: randomUUID() })).toEqual([]);
  expect(traces.history({ ...own, voiceChatRef: { ...chat, voiceChatId: randomUUID() } })).toEqual([]);
  const [entry] = traces.history(own);
  expect(entry).toMatchObject({ messageId: 'stored-user-message', sessionId: own.sessionId, turnId: turn.id });
  expect(entry.steps).toHaveLength(12);
  expect(entry.steps[0]).toMatchObject({ stage: 'selection' });
  expect(entry.steps.at(-1)).toMatchObject({ stage: 'noDispatch' });
  now += 30 * 60 * 1000 + 1;
  expect(traces.history(own)).toEqual([]);
});
