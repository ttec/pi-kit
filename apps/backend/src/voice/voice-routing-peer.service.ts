import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { GetChatCapabilitiesReplySchema, VOICE_CONTRACT_HASHES, VoiceRoutingPeerCallSchema } from '@pi-kit/protocol';
import type { z } from 'zod';
import { PeerProxy } from '../peers/peer-proxy';

export const VOICE_ROUTING_PEER_CONTRACTS = VOICE_CONTRACT_HASHES.filter(({ name }) => name === 'C-W');
if (VOICE_ROUTING_PEER_CONTRACTS.length !== 1) throw new Error('The work routing contract is unavailable.');

@Injectable()
export class VoiceRoutingPeer {
  constructor(private readonly peers: PeerProxy) {}

  pinOwner(owner: string): Promise<() => Promise<void>> {
    return this.peers.pinHistoryOwner(owner);
  }

  async read(
    owner: string,
    call: z.infer<typeof VoiceRoutingPeerCallSchema>,
    current: () => void | Promise<void>,
    signal: AbortSignal,
    timeoutMs = 5000,
  ) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const callId = randomUUID();
    const capabilities = await this.peers.voiceRouting(
      owner,
      'peer-capabilities',
      {
        v: 1,
        op: 'getChatCapabilities',
        callId,
        params: {},
      },
      current,
      deadline,
    );
    const parsed = GetChatCapabilitiesReplySchema.safeParse(capabilities.value);
    if (capabilities.status === 401 || capabilities.status === 403) throw new ForbiddenException();
    if (capabilities.status !== 200 || !parsed.success || !parsed.data.ok || parsed.data.callId !== callId)
      throw new ServiceUnavailableException('The peer does not advertise compatible work routing.');
    const evidence = parsed.data.result;
    if (
      evidence.ownerInstanceId !== owner ||
      !VOICE_ROUTING_PEER_CONTRACTS.every((expected) =>
        evidence.contracts.some(
          ({ name, version, sha256 }) =>
            name === expected.name && version === expected.version && sha256 === expected.sha256,
        ),
      ) ||
      !evidence.operations.some(({ op, versions }) => op === call.op && versions.includes(1))
    )
      throw new ServiceUnavailableException('The peer does not advertise compatible work routing.');
    const reply = await this.peers.voiceRouting(owner, 'peer-read', call, current, deadline);
    if (reply.status === 401 || reply.status === 403) throw new ForbiddenException();
    if (reply.status !== 200) throw new ServiceUnavailableException('The peer routing response is unavailable.');
    return reply.value;
  }
}
