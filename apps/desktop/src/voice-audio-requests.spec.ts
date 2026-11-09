import type { OnBeforeSendHeadersListenerDetails } from 'electron';
import { expect, it } from 'vitest';
import { mayAuthorizeAppRequest, voiceAudioWebSocketUrl } from './voice-audio-requests';

const backend = 'http://127.0.0.1:38092';
const origin = 'app://pi-kit';
const mainFrame = { origin, parent: null };

function allows(overrides: Record<string, unknown> = {}) {
  const details = {
    url: voiceAudioWebSocketUrl(backend),
    method: 'GET',
    resourceType: 'webSocket',
    requestHeaders: { Origin: origin },
    frame: mainFrame,
    webContents: { mainFrame },
    ...overrides,
  } as unknown as OnBeforeSendHeadersListenerDetails;
  return mayAuthorizeAppRequest(details, backend, origin);
}

it('injects authority for only the exact app-origin top-frame audio endpoint', () => {
  expect(allows()).toBe(true);
  expect(allows({ url: voiceAudioWebSocketUrl(backend) + '?other=1' })).toBe(false);
  expect(allows({ url: 'ws://localhost:38092/api/voice-audio/stream' })).toBe(false);
  expect(allows({ requestHeaders: { Origin: 'null' } })).toBe(false);
  expect(allows({ frame: null })).toBe(false);
  expect(allows({ resourceType: 'other', frame: null })).toBe(false);
  expect(allows({ frame: { origin, parent: mainFrame } })).toBe(false);
  expect(allows({ frame: { origin, parent: null } })).toBe(false);
});

it('scopes audio REST authority and preserves existing ordinary HTTP injection', () => {
  const grant = { url: `${backend}/api/voice-audio/grant`, method: 'POST', resourceType: 'xhr' };
  expect(allows(grant)).toBe(true);
  expect(allows({ ...grant, frame: { origin, parent: mainFrame } })).toBe(false);
  expect(allows({ ...grant, url: `${backend}/api/voice-audio/unknown` })).toBe(false);
  expect(allows({ ...grant, url: 'http://127.0.0.1:38093/api/voice-live/start' })).toBe(false);
  expect(allows({ ...grant, url: `${backend}/api/voice-live/start`, frame: null })).toBe(true);
  expect(allows({ ...grant, url: `${backend}/api/voice-live/start`, requestHeaders: {} })).toBe(false);
});
