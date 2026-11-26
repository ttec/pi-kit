import { Body, Controller, ForbiddenException, Header, HttpCode, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  GetDeliveryStatusReplySchema,
  SendChatMessageReplySchema,
  VoiceWorkDeliverySavedStatusSchema,
  VoiceWorkDeliverySendSchema,
  VoiceWorkDeliveryStatusSchema,
  VoiceWorkProposalRequestSchema,
  VoiceWorkProposalReplySchema,
  VoiceWorkProposalDecisionSchema,
  VoiceWorkProposalDecisionReplySchema,
} from '@pi-kit/protocol';
import type { Request } from 'express';
import type { z } from 'zod';
import { authenticatedRequest } from '../app/authenticated-request';
import { Fails, Responds } from '../contract';
import { MetaRepository } from '../db/meta.repository';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceLiveService } from './voice-live.service';
import { VoiceWorkProposals } from './voice-work-proposals';
import { VoiceWorkDelivery } from './voice-work-delivery';

@ApiTags('voice work delivery')
@Controller('voice-work-delivery')
export class VoiceWorkDeliveryController {
  constructor(
    private readonly chats: VoiceChatsService,
    private readonly projects: MetaRepository,
    private readonly live: VoiceLiveService,
    private readonly delivery: VoiceWorkDelivery,
    private readonly proposals: VoiceWorkProposals,
  ) {}

  @Post('send')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Send a work message explicitly authorized by the current desktop voice user' })
  @Responds(SendChatMessageReplySchema)
  @Fails({ 403: 'The owning voice surface is unavailable.', 503: 'The voice session is unavailable.' })
  async send(
    @Req() request: Request,
    @Body({ schema: VoiceWorkDeliverySendSchema }) body: z.output<typeof VoiceWorkDeliverySendSchema>,
  ) {
    const context = authenticatedRequest(request);
    const lease = this.live.leaseLocalRuntime(request, body.handle, body.session);
    return await this.delivery.send(lease, context.signal, body.call);
  }

  @Post('proposal')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read a work proposal from the current desktop voice session' })
  @Responds(VoiceWorkProposalReplySchema)
  @Fails({ 403: 'The owning voice surface is unavailable.', 503: 'The voice session is unavailable.' })
  async proposal(
    @Req() request: Request,
    @Body({ schema: VoiceWorkProposalRequestSchema }) body: z.output<typeof VoiceWorkProposalRequestSchema>,
  ) {
    const lease = this.live.leaseLocalRuntime(request, body.handle, body.session);
    return { proposal: await this.proposals.read(lease) };
  }

  @Post('proposal-decision')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Approve or decline the original work proposal from the current desktop voice session' })
  @Responds(VoiceWorkProposalDecisionReplySchema)
  @Fails({
    403: 'The owning voice surface is unavailable.',
    409: 'The original proposal is no longer pending.',
    503: 'The voice session is unavailable.',
  })
  proposalDecision(
    @Req() request: Request,
    @Body({ schema: VoiceWorkProposalDecisionSchema }) body: z.output<typeof VoiceWorkProposalDecisionSchema>,
  ) {
    const context = authenticatedRequest(request);
    const lease = this.live.leaseLocalRuntime(request, body.handle, body.session);
    return this.proposals.decide(lease, context.signal, body.requestId, body.decision);
  }

  @Post('saved-status')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read a work delivery observation from its saved local voice chat' })
  @Responds(GetDeliveryStatusReplySchema)
  savedStatus(
    @Req() request: Request,
    @Body({ schema: VoiceWorkDeliverySavedStatusSchema }) body: z.output<typeof VoiceWorkDeliverySavedStatusSchema>,
  ) {
    const context = authenticatedRequest(request);
    const assertOwner = async () => {
      context.assertCurrent();
      if (context.identity.kind !== 'owner') throw new ForbiddenException();
      const chat = await this.chats.get(body.source);
      if (!chat || !(await this.projects.listWorkspaces()).some(({ cwd }) => cwd === chat.projectRef.cwd))
        throw new ForbiddenException();
    };
    return this.delivery.savedStatus(body.source, context.signal, assertOwner, body.call);
  }

  @Post('status')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read an explicit work request from the voice surface that authorized it' })
  @Responds(GetDeliveryStatusReplySchema)
  @Fails({ 403: 'The owning voice surface is unavailable.', 503: 'The voice session is unavailable.' })
  async status(
    @Req() request: Request,
    @Body({ schema: VoiceWorkDeliveryStatusSchema }) body: z.output<typeof VoiceWorkDeliveryStatusSchema>,
  ) {
    const context = authenticatedRequest(request);
    const lease = this.live.leaseLocalRuntime(request, body.handle, body.session);
    return await this.delivery.status(lease, context.signal, body.call);
  }
}
