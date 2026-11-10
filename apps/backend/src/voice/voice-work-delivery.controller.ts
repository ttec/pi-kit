import { Body, Controller, ForbiddenException, Header, HttpCode, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  GetDeliveryStatusReplySchema,
  SendChatMessageReplySchema,
  VoiceWorkDeliverySavedStatusSchema,
  VoiceWorkDeliverySendSchema,
  VoiceWorkDeliveryStatusSchema,
} from '@pi-kit/protocol';
import type { Request } from 'express';
import type { z } from 'zod';
import { authenticatedRequest } from '../app/authenticated-request';
import { Fails, Responds } from '../contract';
import { MetaRepository } from '../db/meta.repository';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceLiveService } from './voice-live.service';
import { VoiceWorkDelivery } from './voice-work-delivery';

@ApiTags('voice work delivery')
@Controller('voice-work-delivery')
export class VoiceWorkDeliveryController {
  constructor(
    private readonly chats: VoiceChatsService,
    private readonly projects: MetaRepository,
    private readonly live: VoiceLiveService,
    private readonly delivery: VoiceWorkDelivery,
  ) {}

  @Post('send')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Send a work message explicitly authorized by the current desktop voice user' })
  @Responds(SendChatMessageReplySchema)
  @Fails({ 403: 'The owning voice surface is unavailable.', 503: 'The voice session is unavailable.' })
  send(
    @Req() request: Request,
    @Body({ schema: VoiceWorkDeliverySendSchema }) body: z.output<typeof VoiceWorkDeliverySendSchema>,
  ) {
    const context = authenticatedRequest(request);
    const lease = this.live.leaseLocalRuntime(request, body.handle, body.session);
    return this.delivery.send(lease, context.signal, body.call);
  }

  @Post('saved-status')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read an original work receipt from its saved local voice chat' })
  @Responds(GetDeliveryStatusReplySchema)
  savedStatus(
    @Req() request: Request,
    @Body({ schema: VoiceWorkDeliverySavedStatusSchema }) body: z.output<typeof VoiceWorkDeliverySavedStatusSchema>,
  ) {
    const context = authenticatedRequest(request);
    const assertOwner = () => {
      context.assertCurrent();
      if (context.identity.kind !== 'owner') throw new ForbiddenException();
      const chat = this.chats.get(body.source);
      if (!chat || !this.projects.listWorkspaces().some(({ cwd }) => cwd === chat.projectRef.cwd))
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
  status(
    @Req() request: Request,
    @Body({ schema: VoiceWorkDeliveryStatusSchema }) body: z.output<typeof VoiceWorkDeliveryStatusSchema>,
  ) {
    const context = authenticatedRequest(request);
    const lease = this.live.leaseLocalRuntime(request, body.handle, body.session);
    return this.delivery.status(lease, context.signal, body.call);
  }
}
