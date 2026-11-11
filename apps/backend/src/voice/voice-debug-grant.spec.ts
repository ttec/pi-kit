import { createHmac, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { VOICE_DEBUG_ROUTES, voiceDebugGrantPayload } from '@pi-kit/protocol';
import { readVoiceDebugGrant } from './voice-debug-grant';

it('accepts only a fresh marker signed for the exact debug route', () => {
  const run = randomUUID();
  const time = 1_800_000_000_000;
  const token = 'fixture-owner-token';
  const signature = createHmac('sha256', token)
    .update(voiceDebugGrantPayload(run, String(time), VOICE_DEBUG_ROUTES.start))
    .digest('base64url');
  const marker = `v1.${run}.${time}.${signature}`;
  expect(readVoiceDebugGrant(marker, token, VOICE_DEBUG_ROUTES.start, time)).toBe(run);
  expect(readVoiceDebugGrant(marker, token, VOICE_DEBUG_ROUTES.history, time)).toBeUndefined();
  expect(readVoiceDebugGrant(marker, 'wrong', VOICE_DEBUG_ROUTES.start, time)).toBeUndefined();
  expect(readVoiceDebugGrant(marker, token, VOICE_DEBUG_ROUTES.start, time + 30_001)).toBeUndefined();
  expect(readVoiceDebugGrant(undefined, token, VOICE_DEBUG_ROUTES.start, time)).toBeUndefined();
});
