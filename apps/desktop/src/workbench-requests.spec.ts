import { describe, expect, it } from 'vitest';
import { isReviewedRemoteApi } from '@pi-kit/protocol';
import { mayRequestWorkbenchBackend, type WorkbenchRequestScope } from './workbench-requests';

const backend = 'http://127.0.0.1:45119';
const remoteOwner = '22222222-2222-4222-8222-222222222222';
const entryOwner = '11111111-1111-4111-8111-111111111111';
const proxy = `/api/instances/${remoteOwner}/proxy`;
const secondary = { remoteOwner };

function allowed(path: string, method = 'GET', scope: WorkbenchRequestScope | undefined = secondary) {
  return mayRequestWorkbenchBackend(backend + path, method, backend, scope);
}

describe('fixed workbench native browser authority', () => {
  it('admits ordinary workbench browser and agent requests', () => {
    expect(allowed('/api/threads/repeated/browser', 'GET', 'ordinary')).toBe(true);
    expect(allowed('/api/threads/repeated/browser/action', 'POST', 'ordinary')).toBe(true);
    expect(allowed('/api/copilotkit/agent/pi/run', 'POST', 'ordinary')).toBe(true);
  });

  it.each([
    '/api/threads/repeated/browser',
    '/API/THREADS/repeated/BROWSER/',
    '/api/threads/repeated/%62rowser?ignore=/api/instance',
    '/api/threads/repeated/%2e/browser/action',
    '/api/threads/repeated%2fother/%42rowser/action',
    '/api/instances/remote/threads/repeated/browser?action=inspect',
    '/api/instances/remote/threads/repeated/browser/action',
    `/api/instances/${entryOwner}/proxy/api/threads/repeated/browser`,
    `${proxy}/api/threads/repeated/browser/action`,
  ])('rejects browser authority for %s', (path) => {
    expect(allowed(path)).toBe(false);
    expect(allowed(path, 'POST')).toBe(false);
    expect(mayRequestWorkbenchBackend(backend + path, 'GET', backend, undefined)).toBe(false);
  });

  it('allows entry reads and reviewed runs through the admitted remote owner only', () => {
    for (const path of ['/api/instance', '/api/instances', '/api/workspaces', '/api/settings']) {
      expect(allowed(path)).toBe(true);
    }
    for (const path of ['/api/copilotkit/agent/pi/run', '/api/agui/agent/pi/run']) {
      expect(isReviewedRemoteApi(path, 'POST')).toBe(true);
      expect(allowed(proxy + path + '?run=example', 'POST')).toBe(true);
      expect(allowed(path, 'POST')).toBe(false);
      expect(allowed(`/api/instances/${entryOwner}/proxy${path}`, 'POST')).toBe(false);
      expect(mayRequestWorkbenchBackend(backend + proxy + path, 'POST', backend, undefined)).toBe(false);
    }
    expect(allowed(proxy + '/api/instance', 'GET', {})).toBe(false);
    expect(allowed(proxy.replace('/instances/', '/INSTANCES/') + '/api/instance')).toBe(false);
    expect(allowed(proxy.replace('/proxy', '/pr%6fxy') + '/api/instance')).toBe(false);
    expect(allowed('/api/settings?path=/api/threads/repeated/browser')).toBe(true);
    expect(allowed(proxy + '/api/workspaces/%2Fprojects%2Fbrowser/trust', 'POST')).toBe(true);
  });

  it('keeps non-backend traffic and CORS preflight separate from application authority', () => {
    expect(allowed(proxy + '/api/copilotkit/agent/pi/run', 'OPTIONS')).toBe(true);
    expect(allowed('/api/threads/repeated/browser/action', 'OPTIONS')).toBe(false);
    expect(mayRequestWorkbenchBackend('https://example.com/browser', 'GET', backend, secondary)).toBe(true);
    expect(mayRequestWorkbenchBackend('ws://127.0.0.1:45119/api/voice/audio/stream', 'GET', backend, secondary)).toBe(
      false,
    );
  });
});
