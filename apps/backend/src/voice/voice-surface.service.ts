import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { authenticatedRequest } from '../app/authenticated-request';

interface Surface {
  readonly surfaceId: string;
  readonly epoch: string;
  expiresAt: number;
}
const IDLE_MS = 60_000;
const CAPACITY = 64;

/** Only actual bearer-authenticated local owner requests can obtain or use a surface capability. */
@Injectable()
export class VoiceSurfaceService {
  private readonly surfaces = new Map<string, Surface>();
  private readonly issued = new WeakSet<Surface>();
  private stopping = false;
  open(request: Request) {
    const epoch = this.owner(request);
    if (this.stopping) throw new ServiceUnavailableException('Voice control is stopping.');
    for (const [handle, surface] of this.surfaces) if (surface.expiresAt <= Date.now()) this.surfaces.delete(handle);
    if (this.surfaces.size >= CAPACITY) throw new ServiceUnavailableException('Too many voice surfaces.');
    const handle = randomBytes(32).toString('hex');
    const surface = { surfaceId: randomUUID(), epoch, expiresAt: Date.now() + IDLE_MS };
    this.issued.add(surface);
    this.surfaces.set(handle, surface);
    return { handle, surfaceId: surface.surfaceId, expiresAt: surface.expiresAt };
  }
  resolve(request: Request, handle: string): Surface {
    const epoch = this.owner(request);
    const surface = this.surfaces.get(handle);
    if (!surface || surface.epoch !== epoch) throw new UnauthorizedException('Voice surface is unavailable.');
    this.assertCurrent(surface);
    surface.expiresAt = Date.now() + IDLE_MS;
    return surface;
  }
  assertCurrent(surface: Surface): void {
    if (this.stopping || !this.issued.has(surface) || surface.expiresAt <= Date.now())
      throw new UnauthorizedException('Voice surface is unavailable.');
  }
  stop(): void {
    this.stopping = true;
    this.surfaces.clear();
  }
  private owner(request: Request): string {
    const context = authenticatedRequest(request);
    if (context.identity.kind !== 'owner') throw new UnauthorizedException('Local owner control is required.');
    return context.identity.epoch;
  }
}
export type VoiceSurface = ReturnType<VoiceSurfaceService['resolve']>;
