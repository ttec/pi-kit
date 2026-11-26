import {
  Body,
  Controller,
  Header,
  HttpCode,
  NotFoundException,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { VoiceCatalogPageSchema, VoiceCatalogPreferencesSchema, VoiceCatalogRequestSchema } from '@pi-kit/protocol';
import type { Request } from 'express';
import type { z } from 'zod';
import { authenticatedRequest } from '../app/authenticated-request';
import { Fails, Responds } from '../contract';
import { VoiceCatalogService } from './voice-catalog.service';
import { VoiceChatsService } from './voice-chats.service';

@ApiTags('voice catalog')
@Controller('voice-catalog')
export class VoiceCatalogController {
  constructor(
    private readonly catalog: VoiceCatalogService,
    private readonly chats: VoiceChatsService,
  ) {}

  @Post('list')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read saved local voice chats and installed profile choices' })
  @Responds(VoiceCatalogPageSchema)
  @Fails({ 401: 'A local owner is required.' })
  list(
    @Req() request: Request,
    @Body({ schema: VoiceCatalogRequestSchema }) body: z.infer<typeof VoiceCatalogRequestSchema>,
  ) {
    if (authenticatedRequest(request).identity.kind !== 'owner') throw new UnauthorizedException();
    return this.catalog.list(body.after);
  }

  @Post('preferences')
  @HttpCode(204)
  @ApiOperation({ summary: 'Save local voice defaults or overrides for a saved voice chat' })
  @Fails({ 401: 'A local owner is required.', 404: 'Voice chat not found.' })
  async updatePreferences(
    @Req() request: Request,
    @Body({ schema: VoiceCatalogPreferencesSchema }) body: z.infer<typeof VoiceCatalogPreferencesSchema>,
  ): Promise<void> {
    if (authenticatedRequest(request).identity.kind !== 'owner') throw new UnauthorizedException();
    if (body.scope === 'defaults') await this.chats.setRetentionDays(body.retentionDays);
    else if (body.scope === 'plugin') await this.chats.setPluginPolicy(body.pluginId, body.policy);
    else if (!(await this.chats.setHostPreferences(body.voiceChatRef, body.preferences))) throw new NotFoundException();
  }
}
