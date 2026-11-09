import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  AuthenticatedDeviceContextSchema,
  DEVICE_CONTEXT_DOMAIN,
  DEVICE_CONTEXT_HEADER,
  DEVICE_CONTEXT_MAX_AGE_MS,
  type AuthenticatedDeviceContext,
} from '@pi-kit/protocol';

export type RequestIdentity =
  | { kind: 'owner'; epoch: string }
  | { kind: 'device'; epoch: string; assertion: AuthenticatedDeviceContext }
  | { kind: 'peer'; token: string }
  | { kind: 'unverified' };

export interface AuthenticatedRequest {
  readonly identity: RequestIdentity;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

const authenticated = new WeakMap<Request, AuthenticatedRequest>();
const tickets = new Map<string, { method: string; path: string; expiresAt: number; context: AuthenticatedRequest }>();
const FORWARDING_HEADER = 'x-pi-peer-context';
const MAX_TICKETS = 1024;

function fail(): never {
  throw new UnauthorizedException('Authenticated request context is unavailable.');
}

export function authenticatedRequest(request: Request): AuthenticatedRequest {
  const context = authenticated.get(request);
  if (!context) return fail();
  context.assertCurrent();
  return context;
}

/** Only the private loopback proxy can create this one-use, route-bound handoff. */
export function forwardAuthenticatedRequest(
  context: AuthenticatedRequest,
  method: string,
  path: string,
): { headers: Record<string, string>; release(): void } {
  context.assertCurrent();
  const now = Date.now();
  for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key);
  if (tickets.size >= MAX_TICKETS) return fail();
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticket, { context, method, path, expiresAt: now + DEVICE_CONTEXT_MAX_AGE_MS });
  return {
    headers: { [FORWARDING_HEADER]: ticket },
    release: () => {
      tickets.delete(ticket);
    },
  };
}

function deviceAssertion(value: string, key: string, request: Request): AuthenticatedDeviceContext {
  if (value.length > 12288) return fail();
  const parts = value.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return fail();
  const expected = createHmac('sha256', key)
    .update(DEVICE_CONTEXT_DOMAIN + '\n' + parts[0])
    .digest();
  const actual = Buffer.from(parts[1], 'base64url');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return fail();
  let input: unknown;
  try {
    input = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return fail();
  }
  const parsed = AuthenticatedDeviceContextSchema.safeParse(input);
  if (!parsed.success) return fail();
  const assertion = parsed.data;
  if (
    assertion.method !== request.method ||
    assertion.targetDigest !== createHash('sha256').update(request.originalUrl).digest('hex') ||
    assertion.deviceId !== request.headers['x-pi-device-id'] ||
    assertion.issuedAt > Date.now() ||
    assertion.expiresAt <= Date.now() ||
    assertion.expiresAt <= assertion.issuedAt ||
    assertion.expiresAt - assertion.issuedAt > DEVICE_CONTEXT_MAX_AGE_MS
  )
    return fail();
  return assertion;
}

/** Called after bearer verification. Model arguments and caller identity headers are never authority. */
export function authenticateRequest(request: Request, response: Response, key: string, epoch: string): void {
  const forwarding = request.headers[FORWARDING_HEADER];
  const assertion = request.headers[DEVICE_CONTEXT_HEADER];
  let parent: AuthenticatedRequest | undefined;
  let identity: RequestIdentity;
  if (forwarding !== undefined) {
    if (typeof forwarding !== 'string' || assertion !== undefined) return fail();
    const ticket = tickets.get(forwarding);
    tickets.delete(forwarding);
    if (
      !ticket ||
      ticket.expiresAt <= Date.now() ||
      ticket.method !== request.method ||
      ticket.path !== request.originalUrl
    )
      return fail();
    parent = ticket.context;
    parent.assertCurrent();
    identity = parent.identity;
  } else if (assertion !== undefined) {
    if (typeof assertion !== 'string') return fail();
    identity = { kind: 'device', epoch, assertion: deviceAssertion(assertion, key, request) };
  } else if (request.headers['x-pi-device-id'] !== undefined || request.headers['x-pi-peer-session'] !== undefined) {
    // Legacy routes keep their existing ingress handling. History never consumes this unverified identity.
    if (/\/chat-history\//.test(request.originalUrl) && !request.originalUrl.startsWith('/api/peer/api/'))
      return fail();
    identity = { kind: 'unverified' };
  } else identity = { kind: 'owner', epoch };
  const controller = new AbortController();
  response.once('close', () => {
    if (!response.writableFinished) controller.abort();
  });
  const signal = parent ? AbortSignal.any([controller.signal, parent.signal]) : controller.signal;
  const context: AuthenticatedRequest = {
    identity,
    signal,
    assertCurrent() {
      parent?.assertCurrent();
      if (signal.aborted || (response.destroyed && !response.writableFinished)) return fail();
      if (identity.kind === 'device' && identity.assertion.expiresAt <= Date.now()) return fail();
    },
  };
  authenticated.set(request, context);
}
