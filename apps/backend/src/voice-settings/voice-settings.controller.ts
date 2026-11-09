import { Controller, Get, Header, NotFoundException, Param, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../app/auth.guard';
import { VoiceSettingsAssets, voiceSettingsDocument } from './voice-settings-assets';
import runtime from './voice-settings-runtime.bundle';

/** Public static bytes contain no configuration or credentials; desktop attestation precedes channel initialization. */
@ApiTags('voice-settings')
@Controller('voice-settings')
export class VoiceSettingsController {
  constructor(private readonly assets: VoiceSettingsAssets) {}

  @Public()
  @Get(':resourceId/frame.html')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('X-DNS-Prefetch-Control', 'off')
  @ApiOperation({ summary: 'Get a registered isolated voice settings editor' })
  @ApiProduces('text/html')
  @ApiOkResponse({
    description: 'Registered credential-free editor bytes.',
    content: { 'text/html': { schema: { type: 'string' } } },
  })
  frame(@Param('resourceId') resourceId: string, @Res({ passthrough: true }) response: Response): string {
    const asset = this.assets.get(resourceId);
    if (!asset) throw new NotFoundException();
    const document = voiceSettingsDocument(runtime, asset);
    response.setHeader('Content-Security-Policy', document.csp);
    response.setHeader(
      'Permissions-Policy',
      'microphone=(), camera=(), geolocation=(), display-capture=(), autoplay=(), publickey-credentials-get=()',
    );
    response.setHeader('Referrer-Policy', 'no-referrer');
    return document.html;
  }
}
