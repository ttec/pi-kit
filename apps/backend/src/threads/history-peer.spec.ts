import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GetChatHistoryReplySchema } from '@pi-kit/protocol';
import { historyApiFixture, pairHistoryFixtures } from './history-api.fixture';

const fixtures: Awaited<ReturnType<typeof historyApiFixture>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0).reverse()) await fixture.close();
});
async function pair() {
  const addresses = new Map<string, string>();
  const a = await historyApiFixture('origin', addresses);
  fixtures.push(a);
  const b = await historyApiFixture('owner', addresses);
  fixtures.push(b);
  pairHistoryFixtures(a, b);
  return { a, b };
}
async function remote(
  a: Awaited<ReturnType<typeof historyApiFixture>>,
  b: Awaited<ReturnType<typeof historyApiFixture>>,
  cursor?: string,
) {
  return GetChatHistoryReplySchema.parse(await (await a.post('/api/chat-history/read', b.readCall(cursor))).json());
}

describe('history across the authenticated paired owner gateway', () => {
  it('reads the same selected branch, rejects cross-principal cursors and binds continuations to the original peer session', async () => {
    const { a, b } = await pair();
    const local = GetChatHistoryReplySchema.parse(await (await b.post('/api/chat-history/read', b.readCall())).json());
    const paired = await remote(a, b);
    if (!local.ok || !paired.ok) throw new Error(JSON.stringify({ local, paired }));
    expect(paired.result.items).toEqual(local.result.items);
    expect(await remote(a, b, local.result.nextCursor)).toMatchObject({
      ok: false,
      error: { code: 'CURSOR_MISMATCH' },
    });
    const second = await remote(a, b, paired.result.nextCursor);
    expect(second).toMatchObject({ ok: true, result: { snapshotId: paired.result.snapshotId } });
    await a.sessions.access(b.instances.instanceId, undefined, true);
    expect(await remote(a, b, paired.result.nextCursor)).toMatchObject({
      ok: false,
      error: { code: 'CURSOR_MISMATCH' },
    });
  });

  it('rejects a revoked peer before source access and rechecks grant loss during source and worker waits', async () => {
    for (const boundary of ['read', 'project'] as const) {
      const { a, b } = await pair();
      const revoke = () => b.peerRecords.revoke(a.instances.instanceId, false);
      const originalRead = b.source.read.bind(b.source),
        originalProject = b.source.project.bind(b.source);
      if (boundary === 'read')
        vi.spyOn(b.source, 'read').mockImplementationOnce(async (...args) => {
          const result = await originalRead(...args);
          revoke();
          return result;
        });
      else
        vi.spyOn(b.source, 'project').mockImplementationOnce(async (...args) => {
          const result = await originalProject(...args);
          revoke();
          return result;
        });
      expect(await remote(a, b)).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
      const source = vi.spyOn(b.source, 'read');
      source.mockClear();
      expect(await remote(a, b)).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
      expect(source).not.toHaveBeenCalled();
    }
  });

  it('does not reinterpret an incoming peer as a local owner or permit a second hop', async () => {
    const { a, b } = await pair();
    const token = await a.sessions.access(b.instances.instanceId);
    const body = { ...b.readCall(), params: { ...b.readCall().params, chatRef: a.chatRef } };
    const response = await b.post('/api/peer/api/api/chat-history/read', body, { 'x-pi-peer-session': token });
    expect(GetChatHistoryReplySchema.parse(await response.json())).toMatchObject({
      ok: false,
      error: { code: 'ACCESS_DENIED' },
    });
    const forged = await b.post('/api/chat-history/read', b.readCall(), { 'x-pi-peer-session': token });
    expect(forged.status).toBe(401);
  });
});

function gatewayCall(
  fixture: Awaited<ReturnType<typeof historyApiFixture>>,
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: unknown }>(
    (resolve, reject) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const outgoing = request(
        fixture.gatewayUrl + path,
        {
          method,
          headers: {
            host: new URL(fixture.identity.origin).host,
            origin: fixture.identity.origin,
            ...(bytes ? { 'content-type': 'application/json', 'content-length': String(bytes.length) } : {}),
            ...headers,
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          response.on('error', reject);
          response.on('end', () => {
            try {
              resolve({
                status: response.statusCode ?? 500,
                headers: response.headers,
                body: JSON.parse(Buffer.concat(chunks).toString()) as unknown,
              });
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(bytes);
    },
  );
}

async function phone(fixture: Awaited<ReturnType<typeof historyApiFixture>>) {
  const invitation = fixture.gateway.beginPairing();
  const pending = await gatewayCall(fixture, '/phone/pair', 'POST', { code: invitation.code });
  const id = (pending.body as { id: string }).id;
  const pendingCookie = (pending.headers['set-cookie'] as string[])[0].split(';')[0];
  fixture.gateway.approve(id);
  const approved = await gatewayCall(fixture, '/phone/pair/status', 'GET', undefined, { cookie: pendingCookie });
  const cookie = (approved.headers['set-cookie'] as string[])[0].split(';')[0];
  const session = await gatewayCall(fixture, '/phone/session', 'GET', undefined, { cookie });
  return { id, headers: { cookie, authorization: `Bearer ${(session.body as { token: string }).token}` } };
}

describe('history from a paired device', () => {
  it('preserves large valid URLs on the existing phone project-folder route', async () => {
    const a = await historyApiFixture('large-target');
    fixtures.push(a);
    const device = await phone(a);
    const directory = a.config.defaultCwd + '/.'.repeat(1500);
    expect(directory.length).toBeLessThanOrEqual(4096);
    const path = '/api/project-folders?directory=' + encodeURIComponent(directory).replaceAll('.', '%2E');
    expect(path.length).toBeGreaterThan(8192);
    const local = await fetch(a.url + path, { headers: { authorization: `Bearer ${a.config.token}` } });
    expect(local.status).toBe(200);
    const result = await gatewayCall(a, path, 'GET', undefined, device.headers);
    expect(result.status).toBe(200);
    expect(result.body).toEqual(await local.json());
  });

  it('preserves device authority through self forwarding and refuses forged headers and cross-device replay', async () => {
    const { a } = await pair();
    const firstDevice = await phone(a),
      secondDevice = await phone(a);
    const path = '/api/instances/' + a.instances.instanceId + '/proxy/api/chat-history/read';
    const first = await gatewayCall(a, path, 'POST', a.readCall(), {
      ...firstDevice.headers,
      'x-pi-device-id': 'forged',
      'x-pi-peer-context': 'forged',
      'x-pi-peer-device-context': 'forged',
    });
    expect(first.status).toBe(200);
    const page = GetChatHistoryReplySchema.parse(first.body);
    if (!page.ok) throw new Error(page.error.message);
    const other = await gatewayCall(a, path, 'POST', a.readCall(page.result.nextCursor), secondDevice.headers);
    expect(GetChatHistoryReplySchema.parse(other.body)).toMatchObject({
      ok: false,
      error: { code: 'CURSOR_MISMATCH' },
    });
    const source = vi.spyOn(a.source, 'read');
    source.mockClear();
    a.instances.revokeDevice(firstDevice.id);
    const revoked = await gatewayCall(a, path, 'POST', a.readCall(), firstDevice.headers);
    expect(GetChatHistoryReplySchema.parse(revoked.body)).toMatchObject({
      ok: false,
      error: { code: 'ACCESS_DENIED' },
    });
    expect(source).not.toHaveBeenCalled();
    expect(Object.keys(first.headers).some((header) => header.startsWith('x-pi-peer-'))).toBe(false);
  });

  it('revokes a relayed device while the owner waits and releases no history', async () => {
    const { a, b } = await pair();
    const device = await phone(a);
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = b.source.read.bind(b.source);
    vi.spyOn(b.source, 'read').mockImplementationOnce(async (...args) => {
      entered();
      await blocked;
      return original(...args);
    });
    const response = gatewayCall(
      a,
      '/api/instances/' + b.instances.instanceId + '/proxy/api/chat-history/read',
      'POST',
      b.readCall(),
      device.headers,
    );
    const outcome = response.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    await waiting;
    await a.gateway.revoke(device.id);
    release();
    expect(await outcome).toHaveProperty('error');
    expect(() => a.sessions.target(b.instances.instanceId, device.id)).toThrow();
  });
});
