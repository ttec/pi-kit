import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { VOICE_DEBUG_HEADER, voiceDebugGrantPayload, type VoiceDebugRoute } from '@pi-kit/protocol';

const grant =
  /^v1\.([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.(\d{13})\.([A-Za-z0-9_-]{43})$/u;

/** The caller must separately authenticate the local owner and resolve its exact surface. */
export function readVoiceDebugGrant(
  value: unknown,
  ownerToken: string,
  route: VoiceDebugRoute,
  now = Date.now(),
): string | undefined {
  if (typeof value !== 'string') return;
  const match = grant.exec(value);
  if (!match) return;
  const [, run, time, signature] = match;
  if (Math.abs(now - Number(time)) > 30_000) return;
  const expected = createHmac('sha256', ownerToken)
    .update(voiceDebugGrantPayload(run, time, route))
    .digest('base64url');
  if (timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return run;
  return undefined;
}

export function voiceDebugRunForRequest(request: Request, route: VoiceDebugRoute): string | undefined {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return;
  return readVoiceDebugGrant(request.headers[VOICE_DEBUG_HEADER], authorization.slice('Bearer '.length), route);
}
