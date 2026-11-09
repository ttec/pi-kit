import { Body, Controller, Header, HttpCode, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import type { z } from 'zod';
import {
  VoiceAudioGrantRequestSchema,
  VoiceAudioGrantResultSchema,
  VoiceAudioInterruptRequestSchema,
  VoiceAudioInterruptResultSchema,
  VoiceAudioPairRequestSchema,
  VoiceSidecarPairedConnectionSchema,
} from '@pi-kit/protocol';
import { Fails, Responds } from '../contract';
import { AudioSessionService } from './audio-session.service';

/** Desktop-only local audio. The stream upgrade is authenticated separately. */
@ApiTags('voice audio')
@Controller('voice-audio')
export class AudioSessionController {
  constructor(private readonly audio: AudioSessionService) {}

  @Post('pair')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Pair a manually launched local audio sidecar' })
  @Responds(VoiceSidecarPairedConnectionSchema)
  @Fails({ 413: 'Audio control JSON exceeds the size limit.', 503: 'Local audio sidecar pairing is unavailable.' })
  pair(
    @Req() request: Request,
    @Body({ schema: VoiceAudioPairRequestSchema }) body: z.infer<typeof VoiceAudioPairRequestSchema>,
  ) {
    return this.audio.pair(request, body);
  }

  @Post('grant')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Issue a single-use audio grant for the current local voice session' })
  @Responds(VoiceAudioGrantResultSchema)
  @Fails({
    409: 'The live voice session is unavailable.',
    413: 'Audio control JSON exceeds the size limit.',
    503: 'The local audio sidecar is unavailable.',
  })
  grant(
    @Req() request: Request,
    @Body({ schema: VoiceAudioGrantRequestSchema }) body: z.infer<typeof VoiceAudioGrantRequestSchema>,
  ) {
    return this.audio.grant(request, body);
  }

  @Post('interrupt')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Interrupt playback on the current local audio connection' })
  @Responds(VoiceAudioInterruptResultSchema)
  @Fails({
    409: 'Playback is unavailable.',
    413: 'Audio control JSON exceeds the size limit.',
    503: 'Live voice is unavailable.',
  })
  interrupt(
    @Req() request: Request,
    @Body({ schema: VoiceAudioInterruptRequestSchema }) body: z.infer<typeof VoiceAudioInterruptRequestSchema>,
  ) {
    return this.audio.interrupt(request, body);
  }
}
