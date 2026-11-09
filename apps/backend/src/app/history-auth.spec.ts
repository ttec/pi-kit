import 'reflect-metadata';
import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { DEVICE_CONTEXT_DOMAIN, DEVICE_CONTEXT_HEADER } from '@pi-kit/protocol';
import { authenticateRequest, authenticatedRequest, forwardAuthenticatedRequest } from './authenticated-request';
import { BearerTokenGuard } from './auth.guard';
import type { BackendConfig } from './config';

function requestContext(headers: Record<string, string>): ExecutionContext {
  const request = { headers, method: 'POST', originalUrl: '/api/chat-history/read' };
  return {
    getHandler: () =>
      function history() {
        return undefined;
      },
    getClass: () => class History {},
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => Object.assign(new EventEmitter(), { destroyed: false }),
    }),
  } as unknown as ExecutionContext;
}

describe('history authentication boundary', () => {
  const guard = new BearerTokenGuard(new Reflector(), { token: 'owner-test-token' } as BackendConfig);

  it('does not promote a caller-supplied internal forwarding ticket to owner authority', () => {
    const context = requestContext({
      authorization: 'Bearer owner-test-token',
      'x-pi-peer-context': 'fabricated-forwarding-ticket',
    });
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('does not promote a device ID without the authenticated gateway assertion', () => {
    const context = requestContext({
      authorization: 'Bearer owner-test-token',
      'x-pi-device-id': 'forged-device',
    });
    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });

  it('keeps the outer bearer boundary independent of history domain errors', () => {
    expect(() => guard.canActivate(requestContext({}))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(requestContext({ authorization: 'Bearer wrong' }))).toThrow(UnauthorizedException);
    expect(guard.canActivate(requestContext({ authorization: 'Bearer owner-test-token' }))).toBe(true);
  });
});

describe('private history request authority', () => {
  const key = 'gateway-fixture-secret';
  const path = '/api/chat-history/read';
  function request(headers: Record<string, string> = {}, target = path) {
    return { headers, method: 'POST', originalUrl: target } as Request;
  }
  function response() {
    return Object.assign(new EventEmitter(), { destroyed: false, writableFinished: false }) as Response;
  }

  it('accepts the exact signed target digest but rejects equivalent encoding and query changes', () => {
    const target = '/api/project-folders?directory=%2E&other=one';
    const now = Date.now();
    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        deviceId: 'device',
        grantHash: 'a'.repeat(64),
        gatewayEpoch: randomUUID(),
        method: 'POST',
        targetDigest: createHash('sha256').update(target).digest('hex'),
        issuedAt: now,
        expiresAt: now + 30000,
      }),
    ).toString('base64url');
    const signature = createHmac('sha256', key)
      .update(DEVICE_CONTEXT_DOMAIN + '\n' + payload)
      .digest('base64url');
    const headers = { 'x-pi-device-id': 'device', [DEVICE_CONTEXT_HEADER]: payload + '.' + signature };
    const exact = request(headers, target);
    authenticateRequest(exact, response(), key, 'launch');
    expect(authenticatedRequest(exact).identity.kind).toBe('device');
    for (const mismatch of [target.replace('%2E', '%2e'), target.replace('%2E', '.'), target.replace('one', 'two')]) {
      expect(() => authenticateRequest(request(headers, mismatch), response(), key, 'launch')).toThrow(
        UnauthorizedException,
      );
    }
  });

  it('consumes a route-bound forwarding ticket once and never trusts a copied request', () => {
    const original = request();
    authenticateRequest(original, response(), key, 'launch-one');
    const authority = authenticatedRequest(original);
    const handoff = forwardAuthenticatedRequest(authority, 'POST', path);
    const forwarded = request(handoff.headers);
    authenticateRequest(forwarded, response(), key, 'different-loopback-authentication');
    expect(authenticatedRequest(forwarded).identity).toEqual({ kind: 'owner', epoch: 'launch-one' });
    expect(() => authenticateRequest(request(handoff.headers), response(), key, 'launch')).toThrow(
      UnauthorizedException,
    );
    expect(() => authenticatedRequest({ ...original } as Request)).toThrow(UnauthorizedException);
    const wrongRoute = forwardAuthenticatedRequest(authority, 'POST', path);
    expect(() =>
      authenticateRequest(request(wrongRoute.headers, '/api/chat-history/search'), response(), key, 'launch'),
    ).toThrow(UnauthorizedException);
    const released = forwardAuthenticatedRequest(authority, 'POST', path);
    released.release();
    expect(() => authenticateRequest(request(released.headers), response(), key, 'launch')).toThrow(
      UnauthorizedException,
    );
  });

  it('keeps app-launch connection identity distinct and cancels the forwarded owner when ingress disconnects', () => {
    const first = request(),
      second = request();
    const originalResponse = response();
    authenticateRequest(first, originalResponse, key, 'launch-one');
    authenticateRequest(second, response(), key, 'launch-two');
    expect(authenticatedRequest(first).identity).not.toEqual(authenticatedRequest(second).identity);
    const forwarded = request(forwardAuthenticatedRequest(authenticatedRequest(first), 'POST', path).headers);
    authenticateRequest(forwarded, response(), key, 'launch-one');
    originalResponse.emit('close');
    expect(() => authenticatedRequest(forwarded)).toThrow(UnauthorizedException);
  });

  it.each(['signature', 'method', 'path', 'device', 'expiry', 'future', 'unknown'] as const)(
    'rejects a %s defect in a device assertion without local fallback',
    (defect) => {
      const now = Date.now();
      const claims = {
        v: 1,
        deviceId: 'device',
        grantHash: 'a'.repeat(64),
        gatewayEpoch: randomUUID(),
        method: 'POST',
        targetDigest: createHash('sha256').update(path).digest('hex'),
        issuedAt: now,
        expiresAt: now + 30000,
      };
      if (defect === 'path')
        claims.targetDigest = createHash('sha256').update('/api/chat-history/search').digest('hex');
      if (defect === 'method') claims.method = 'GET';
      if (defect === 'device') claims.deviceId = 'different';
      if (defect === 'expiry') claims.expiresAt = now - 1;
      if (defect === 'future') {
        claims.issuedAt = now + 10000;
        claims.expiresAt = now + 20000;
      }
      const payload = Buffer.from(
        JSON.stringify({ ...claims, ...(defect === 'unknown' ? { principalId: 'owner' } : {}) }),
      ).toString('base64url');
      const signature = createHmac('sha256', defect === 'signature' ? 'wrong-key' : key)
        .update(DEVICE_CONTEXT_DOMAIN + '\n' + payload)
        .digest('base64url');
      expect(() =>
        authenticateRequest(
          request({ 'x-pi-device-id': 'device', [DEVICE_CONTEXT_HEADER]: payload + '.' + signature }),
          response(),
          key,
          'launch',
        ),
      ).toThrow(UnauthorizedException);
    },
  );
});
