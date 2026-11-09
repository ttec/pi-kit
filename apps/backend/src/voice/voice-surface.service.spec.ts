import { describe, expect, it } from 'vitest';
import type { Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import { authenticateRequest } from '../app/authenticated-request';
import { VoiceSurfaceService } from './voice-surface.service';

function request(epoch = 'epoch', headers = {}) {
  const req = { headers, originalUrl: '/api/voice-live/surface', method: 'POST' } as Request;
  authenticateRequest(req, new EventEmitter() as Response, 'token', epoch);
  return req;
}
describe('local voice surface authority', () => {
  it('issues distinct surface authority and rejects body identity, copied requests and another launch', () => {
    const service = new VoiceSurfaceService();
    const req = request();
    const a = service.open(req);
    const b = service.open(req);
    expect(a.surfaceId).not.toBe(b.surfaceId);
    expect(service.resolve(req, a.handle).surfaceId).toBe(a.surfaceId);
    expect(() => service.resolve(req, a.surfaceId)).toThrow();
    expect(() => service.resolve({ ...req } as Request, a.handle)).toThrow();
    expect(() => service.resolve(request('another'), a.handle)).toThrow();
    expect(() => service.open(request('epoch', { 'x-pi-device-id': 'forged' }))).toThrow();
    service.stop();
    expect(() => service.resolve(req, a.handle)).toThrow();
  });
});
