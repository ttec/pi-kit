import {
  Body,
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { z } from 'zod';
import {
  CreateWorkChatReplySchema,
  GetChatCapabilitiesCallSchema,
  GetChatCapabilitiesReplySchema,
  SetCurrentChatReplySchema,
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
import { VOICE_ROUTING_PEER_CONTRACTS, VoiceRoutingPeer } from './voice-routing-peer.service';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceLiveService } from './voice-live.service';
import { WorkRoutingService, type WorkRoutingContext } from './work-routing.service';

const peerOperations = ['findProjects', 'findChats', 'getChatStatus', 'listWorkModels'] as const;

@ApiTags('voice routing')
@Controller('voice-routing')
export class VoiceRoutingController {
  constructor(
    private readonly routing: WorkRoutingService,
    private readonly access: HistoryAccessService,
    private readonly peers: VoiceRoutingPeer,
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
    const context = await this.localContext(request, body.source);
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
    const context = await this.localContext(request, body.source);
    const projectRef = body.params.projectRef ?? (await this.chats.get(body.source))?.projectRef;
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
    const context = await this.localContext(request, session.voiceChatRef);
    try {
      const lease = this.live.leaseLocalRuntime(request, handle, session);
      lease.assertCurrent();
      const live = await this.sessions.binding(session);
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
  async capabilities(
    @Req() request: Request,
    @Body({ schema: GetChatCapabilitiesCallSchema }) body: z.infer<typeof GetChatCapabilitiesCallSchema>,
  ) {
    await (await this.peerContext(request)).assertCurrent();
    return GetChatCapabilitiesReplySchema.parse({
      v: 1,
      callId: body.callId,
      ok: true,
      result: {
        ownerInstanceId: this.instances.instanceId,
        contracts: VOICE_ROUTING_PEER_CONTRACTS,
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
    const context = await this.peerContext(request);
    if (
      (call.op === 'findChats' && call.params.type !== 'work') ||
      (call.op === 'getChatStatus' && call.params.chatRef.type !== 'work')
    )
      throw new ForbiddenException('Only work chats can be read through this route.');
    return VoiceRoutingPeerReplySchema.parse(await this.routing.execute(call, context));
  }

  private async localContext(request: Request, source: VoiceChatRef): Promise<WorkRoutingContext> {
    const authority = authenticatedRequest(request);
    if (authority.identity.kind !== 'owner') throw new UnauthorizedException();
    const principal = this.access.forRequest(request);
    const actor = await principal.authorize();
    const assertCurrent = async () => {
      const current = await principal.authorize();
      if (current.principalId !== actor.principalId || current.connectionId !== actor.connectionId)
        throw new ForbiddenException('The owner connection changed.');
      const chat = await this.chats.get(source);
      if (!chat || !(await this.projects.listWorkspaces()).some(({ cwd }) => cwd === chat.projectRef.cwd))
        throw new ForbiddenException('The source chat is unavailable.');
    };
    await assertCurrent();
    return {
      ...actor,
      source,
      allowRemote: true,
      assertCurrent,
      remote: (owner, call) =>
        this.peers.read(owner, VoiceRoutingPeerCallSchema.parse(call), assertCurrent, authority.signal),
    };
  }

  private async peerContext(request: Request): Promise<WorkRoutingContext> {
    if (authenticatedRequest(request).identity.kind !== 'peer') throw new UnauthorizedException();
    const principal = this.access.forRequest(request);
    const actor = await principal.authorize();
    return {
      ...actor,
      allowRemote: false,
      assertCurrent: async () => {
        const current = await principal.authorize();
        if (current.principalId !== actor.principalId || current.connectionId !== actor.connectionId)
          throw new ForbiddenException('The peer connection changed.');
      },
    };
  }
}
