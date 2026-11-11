import { randomUUID } from 'node:crypto';
import type { OnBeforeSendHeadersListenerDetails } from 'electron';
import { expect, it } from 'vitest';
import { VOICE_DEBUG_HEADER, VOICE_DEBUG_ROUTES } from '@pi-kit/protocol';
import { markVoiceDebugRequest, voiceDebugAtStartup } from './voice-debug-requests';

const backend = 'http://127.0.0.1:39900';
const origin = 'app://pi-kit';
const token = 'owner-test-token';
const run = randomUUID();
const now = 1_800_000_000_000;

function request(path: string = VOICE_DEBUG_ROUTES.start) {
  const frame = { parent: null };
  return {
    method: 'POST',
    url: backend + path,
    frame,
    webContents: { id: 10, mainFrame: frame },
    requestHeaders: { Origin: origin, 'X-Pi-Kit-Voice-Debug': 'caller-forged' },
  } as unknown as OnBeforeSendHeadersListenerDetails;
}

it('strips renderer markers and signs only a marked top-level desktop launch on the two permitted paths', () => {
  expect(voiceDebugAtStartup(['pi-kit', '--voice-debug=false'])).toBe(false);
  expect(voiceDebugAtStartup(['pi-kit', '--voice-debug'])).toBe(true);
  const off = request();
  markVoiceDebugRequest(off, backend, origin, 10, token, undefined, now);
  expect(off.requestHeaders).toEqual({ Origin: origin });
  const enabled = request();
  markVoiceDebugRequest(enabled, backend, origin, 10, token, run, now);
  expect(enabled.requestHeaders[VOICE_DEBUG_HEADER]).toMatch(new RegExp(`^v1\\.${run}\\.${now}\\.[A-Za-z0-9_-]{43}$`));
  for (const denied of [
    request('/api/voice-live/text'),
    { ...request(), frame: { parent: {} } },
    { ...request(), webContents: undefined },
  ]) {
    markVoiceDebugRequest(denied as OnBeforeSendHeadersListenerDetails, backend, origin, 10, token, run, now);
    expect(denied.requestHeaders).toEqual({ Origin: origin });
  }
});
