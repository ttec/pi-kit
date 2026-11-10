import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { z } from 'zod';
import {
  CreateWorkChatReplySchema,
  GetChatCapabilitiesCallSchema,
  GetChatCapabilitiesReplySchema,
  SetCurrentChatReplySchema,
  VOICE_CONTRACT_HASHES,
  VoiceRoutingPeerCallSchema,
  VoiceRoutingPeerReplySchema,
  VoiceRoutingReadReplySchema,
  VoiceRoutingReadSchema,
  VoiceRoutingCreateSchema,
  VoiceRoutingSelectSchema,
  type VoiceChatRef,
} from '@pi-kit/protocol';
import { authenticatedRequest } from '../app/authenticated-request';
import { Fails, Remote, Responds } from '../contract';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { VoiceSessionRepository } from '../db/voice-session.repository';
import { VoiceWriteRejected } from '../db/voice-session-write-guard';
import { HistoryAccessService } from '../peers/history-access.service';
import { PeerProxy } from '../peers/peer-proxy';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceLiveService } from './voice-live.service';
import { WorkRoutingService, type WorkRoutingContext } from './work-routing.service';

const contracts = VOICE_CONTRACT_HASHES.filter(({ name }) => name === 'C-W');
if (contracts.length !== 1) throw new Error('The work routing contract is unavailable.');
const peerOperations = ['findProjects', 'findChats', 'getChatStatus', 'listWorkModels'] as const;

@ApiTags('voice routing')
@Controller('voice-routing')
export class VoiceRoutingController {
  constructor(
    private readonly routing: WorkRoutingService,
    private readonly access: HistoryAccessService,
    private readonly peers: PeerProxy,
    private readonly instances: InstanceRepository,
    private readonly projects: MetaRepository,
    private readonly chats: VoiceChatsService,
    private readonly sessions: VoiceSessionRepository,
    private readonly live: VoiceLiveService,
  ) {}

  @Post('read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read work targets and assignments for a saved local voice chat' })
  @Responds(VoiceRoutingReadReplySchema)
  @Fails({ 401: 'A local owner is required.', 403: 'The source chat is unavailable.' })
  async read(
    @Req() request: Request,
    @Body({ schema: VoiceRoutingReadSchema }) body: z.infer<typeof VoiceRoutingReadSchema>,
  ) {
    const context = this.localContext(request, body.source);
    return VoiceRoutingReadReplySchema.parse(await this.routing.execute(body.call, context));
  }

  @Post('create')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Create an empty work chat from a saved local voice chat' })
  @Responds(CreateWorkChatReplySchema)
  @Fails({ 401: 'A local owner is required.', 403: 'The source chat is unavailable.' })
  async create(
    @Req() request: Request,
    @Body({ schema: VoiceRoutingCreateSchema }) body: z.infer<typeof VoiceRoutingCreateSchema>,
  ) {
    const context = this.localContext(request, body.source);
    const projectRef = body.params.projectRef ?? this.chats.get(body.source)?.projectRef;
    if (!projectRef) throw new ForbiddenException('The source chat is unavailable.');
    return CreateWorkChatReplySchema.parse(
      await this.routing.execute(
        { v: 1, op: 'createWorkChat', callId: body.callId, params: { ...body.params, projectRef } },
        context,
      ),
    );
  }

  @Post('select')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Change the persistent work target of this live voice session' })
  @Responds(SetCurrentChatReplySchema)
  @Fails({
    401: 'A local owner and voice surface are required.',
    403: 'The source session is unavailable.',
    503: 'Voice is unavailable.',
  })
  async select(
    @Req() request: Request,
    @Body({ schema: VoiceRoutingSelectSchema }) body: z.infer<typeof VoiceRoutingSelectSchema>,
  ) {
    const { call, handle, session } = body;
    const context = this.localContext(request, session.voiceChatRef);
    try {
      const lease = this.live.leaseLocalRuntime(request, handle, session);
      lease.assertCurrent();
      const live = this.sessions.binding(session);
      return SetCurrentChatReplySchema.parse(
        await this.routing.execute(call, {
          ...context,
          live,
          assertCurrent: () => {
            context.assertCurrent();
            lease.assertCurrent();
          },
        }),
      );
    } catch (error) {
      if (error instanceof VoiceWriteRejected) throw new ForbiddenException('The source session is unavailable.');
      throw error;
    }
  }

  @Post('peer-capabilities')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Remote()
  @ApiOperation({ summary: 'Read the routing operations available to an authenticated paired instance' })
  @Responds(GetChatCapabilitiesReplySchema)
  @Fails({ 401: 'An authenticated peer is required.' })
  capabilities(
    @Req() request: Request,
    @Body({ schema: GetChatCapabilitiesCallSchema }) body: z.infer<typeof GetChatCapabilitiesCallSchema>,
  ) {
    this.peerContext(request).assertCurrent();
    return GetChatCapabilitiesReplySchema.parse({
      v: 1,
      callId: body.callId,
      ok: true,
      result: {
        ownerInstanceId: this.instances.instanceId,
        contracts,
        operations: peerOperations.map((op) => ({ op, versions: [1] })),
        historySources: [],
      },
    });
  }

  @Post('peer-read')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Remote()
  @ApiOperation({ summary: 'Read work discovery information owned by this paired instance' })
  @Responds(VoiceRoutingPeerReplySchema)
  @Fails({ 401: 'An authenticated peer is required.', 403: 'The requested work target is outside this instance.' })
  async peerRead(
    @Req() request: Request,
    @Body({ schema: VoiceRoutingPeerCallSchema }) call: z.infer<typeof VoiceRoutingPeerCallSchema>,
  ) {
    const context = this.peerContext(request);
    if (
      (call.op === 'findChats' && call.params.type !== 'work') ||
      (call.op === 'getChatStatus' && call.params.chatRef.type !== 'work')
    )
      throw new ForbiddenException('Only work chats can be read through this route.');
    return VoiceRoutingPeerReplySchema.parse(await this.routing.execute(call, context));
  }

  private localContext(request: Request, source: VoiceChatRef): WorkRoutingContext {
    const authority = authenticatedRequest(request);
    if (authority.identity.kind !== 'owner') throw new UnauthorizedException();
    const principal = this.access.forRequest(request);
    const actor = principal.authorize();
    const assertCurrent = () => {
      const current = principal.authorize();
      if (current.principalId !== actor.principalId || current.connectionId !== actor.connectionId)
        throw new ForbiddenException('The owner connection changed.');
      const chat = this.chats.get(source);
      if (!chat || !this.projects.listWorkspaces().some(({ cwd }) => cwd === chat.projectRef.cwd))
        throw new ForbiddenException('The source chat is unavailable.');
    };
    assertCurrent();
    return {
      ...actor,
      source,
      allowRemote: true,
      assertCurrent,
      remote: (owner, call) =>
        this.remote(owner, VoiceRoutingPeerCallSchema.parse(call), assertCurrent, authority.signal),
    };
  }

  private peerContext(request: Request): WorkRoutingContext {
    if (authenticatedRequest(request).identity.kind !== 'peer') throw new UnauthorizedException();
    const principal = this.access.forRequest(request);
    const actor = principal.authorize();
    return {
      ...actor,
      allowRemote: false,
      assertCurrent: () => {
        const current = principal.authorize();
        if (current.principalId !== actor.principalId || current.connectionId !== actor.connectionId)
          throw new ForbiddenException('The peer connection changed.');
      },
    };
  }

  private async remote(
    owner: string,
    call: z.infer<typeof VoiceRoutingPeerCallSchema>,
    current: () => void,
    signal: AbortSignal,
  ) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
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
      !contracts.every((expected) =>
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
