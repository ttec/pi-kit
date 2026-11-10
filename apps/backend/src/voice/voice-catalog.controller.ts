import { Body, Controller, Header, HttpCode, Post, Req, UnauthorizedException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { VoiceCatalogPageSchema, VoiceCatalogRequestSchema } from '@pi-kit/protocol';
import type { Request } from 'express';
import type { z } from 'zod';
import { authenticatedRequest } from '../app/authenticated-request';
import { Fails, Responds } from '../contract';
import { VoiceCatalogService } from './voice-catalog.service';

@ApiTags('voice catalog')
@Controller('voice-catalog')
export class VoiceCatalogController {
  constructor(private readonly catalog: VoiceCatalogService) {}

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
}
