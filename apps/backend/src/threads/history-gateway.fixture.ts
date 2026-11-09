import { request } from 'node:http';
import type { historyApiFixture } from './history-api.fixture';

export function gatewayCall(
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

export async function phone(fixture: Awaited<ReturnType<typeof historyApiFixture>>) {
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
