import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { authenticatedRequest } from '../app/authenticated-request';
import { InstanceRepository } from '../db/instance.repository';
import { PeerProofs } from './peer-proofs';
import { PeerSessions } from './peer-sessions';

/** An application-owned live authority, never a transport/model parameter. */
export interface HistoryPrincipal {
  readonly signal?: AbortSignal;
  authorize():
    | { principalId: string; connectionId: string; deviceId?: string; relayAllowed: boolean }
    | Promise<{ principalId: string; connectionId: string; deviceId?: string; relayAllowed: boolean }>;
}

@Injectable()
export class HistoryAccessService {
  constructor(
    private readonly instances: InstanceRepository,
    private readonly sessions: PeerSessions,
  ) {}

  forRequest(request: Request): HistoryPrincipal {
    const context = authenticatedRequest(request);
    return {
      signal: context.signal,
      authorize: async () => {
        context.assertCurrent();
        const identity = context.identity;
        if (identity.kind === 'owner')
          return {
            principalId: `owner:${this.instances.instanceId}`,
            connectionId: identity.epoch,
            relayAllowed: true,
          };
        if (identity.kind === 'device') {
          const { deviceId, grantHash, gatewayEpoch } = identity.assertion;
          const current = (await this.instances.devices()).find(
            (grant) => grant.id === deviceId && grant.cookieHash === grantHash,
          );
          context.assertCurrent();
          if (!current) throw new Error('Device grant revoked.');
          return {
            principalId: `device:${deviceId}`,
            connectionId: JSON.stringify([identity.epoch, gatewayEpoch, grantHash]),
            deviceId,
            relayAllowed: true,
          };
        }
        if (identity.kind === 'peer') {
          const session = await this.sessions.authorize(identity.token);
          context.assertCurrent();
          if (session.relay && !session.actor) throw new Error('Relay actor unavailable.');
          return {
            principalId: JSON.stringify(['peer', session.peerId, session.relay ? session.actor : null]),
            connectionId: JSON.stringify([this.sessions.bootId, PeerProofs.digest(identity.token)]),
            relayAllowed: false,
          };
        }
        throw new Error('Authenticated actor unavailable.');
      },
    };
  }
}
