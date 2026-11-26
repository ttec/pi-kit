import { Body, Controller, Header, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  VoiceSurfaceOpenSchema,
  VoiceSurfaceOpenedSchema,
  VoiceLiveStartSchema,
  VoiceStartSessionReplySchema,
  VoiceLiveTextSchema,
  VoiceSubmitTextReplySchema,
  VoiceLiveEndSchema,
  VoiceEndSessionReplySchema,
  VoiceLiveHeartbeatSchema,
  VoiceLiveStatusRequestSchema,
  VoiceLiveStatusSchema,
  VoiceCaptionHistoryRequestSchema,
  VoiceCaptionHistorySchema,
  VoiceCaptionStreamEventSchema,
  VoiceCaptionStreamSchema,
  VoiceDebugHistoryRequestSchema,
  VoiceDebugHistorySchema,
} from '@pi-kit/protocol';
import { Fails, Responds, Streams } from '../contract';
import { VoiceLiveService } from './voice-live.service';
import { VoiceSurfaceService } from './voice-surface.service';

/** Local control only. History has its separately reviewed remote capability. */
@ApiTags('voice live')
@Controller('voice-live')
export class VoiceLiveController {
  constructor(
    private readonly live: VoiceLiveService,
    private readonly surfaces: VoiceSurfaceService,
  ) {}
  @Post('surface')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Register an authenticated local voice surface' })
  @Responds(VoiceSurfaceOpenedSchema)
  @Fails({ 503: 'Voice surface registration is unavailable.' })
  surface(
    @Req() request: Request,
    @Body({ schema: VoiceSurfaceOpenSchema }) _body: z.infer<typeof VoiceSurfaceOpenSchema>,
  ) {
    return VoiceSurfaceOpenedSchema.parse(this.surfaces.open(request));
  }
  @Post('start')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Start or take over a local voice session' })
  @Responds(VoiceStartSessionReplySchema)
  @Fails({ 503: 'Live voice is unavailable.' })
  start(@Req() request: Request, @Body({ schema: VoiceLiveStartSchema }) body: z.infer<typeof VoiceLiveStartSchema>) {
    return this.live.start(request, body);
  }
  @Post('text')
  @HttpCode(200)
  @ApiOperation({ summary: 'Store exact text and apply it to this live conversation once' })
  @Responds(VoiceSubmitTextReplySchema)
  @Fails({ 503: 'Live voice is unavailable.' })
  async text(
    @Req() request: Request,
    @Body({ schema: VoiceLiveTextSchema }) body: z.infer<typeof VoiceLiveTextSchema>,
  ) {
    return await this.live.text(request, body);
  }
  @Post('end')
  @HttpCode(200)
  @ApiOperation({ summary: 'Explicitly end a local voice session' })
  @Responds(VoiceEndSessionReplySchema)
  @Fails({ 503: 'Live voice is unavailable.' })
  async end(@Req() request: Request, @Body({ schema: VoiceLiveEndSchema }) body: z.infer<typeof VoiceLiveEndSchema>) {
    return await this.live.end(request, body);
  }
  @Post('heartbeat')
  @HttpCode(200)
  @ApiOperation({ summary: 'Renew the bound local control connection' })
  @Responds(VoiceLiveStatusSchema)
  @Fails({ 409: 'The voice session is no longer active.', 503: 'Live voice is unavailable.' })
  async heartbeat(
    @Req() request: Request,
    @Body({ schema: VoiceLiveHeartbeatSchema }) body: z.infer<typeof VoiceLiveHeartbeatSchema>,
  ) {
    return await this.live.heartbeat(request, body);
  }
  @Post('status')
  @HttpCode(200)
  @ApiOperation({ summary: 'Inspect local voice ownership without changing it' })
  @Responds(VoiceLiveStatusSchema)
  @Fails({ 403: 'The voice chat is unavailable.', 503: 'Live voice is unavailable.' })
  async status(
    @Req() request: Request,
    @Body({ schema: VoiceLiveStatusRequestSchema }) body: z.infer<typeof VoiceLiveStatusRequestSchema>,
  ) {
    return await this.live.status(request, body);
  }

  @Post('captions')
  @ApiOperation({ summary: 'Observe live captions on the owning desktop surface' })
  @Streams(VoiceCaptionStreamEventSchema, 'Live transcript fragments for the exact local session.', 'text/event-stream')
  @Fails({ 409: 'The voice session is no longer active.', 503: 'Live voice is unavailable.' })
  captions(
    @Req() request: Request,
    @Res() response: Response,
    @Body({ schema: VoiceCaptionStreamSchema }) body: z.infer<typeof VoiceCaptionStreamSchema>,
  ): void {
    const subscribe = this.live.captions(request, body);
    response.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    response.flushHeaders();
    const stop = subscribe(
      (event) => !response.writableEnded && response.write(`data: ${JSON.stringify(event)}\n\n`),
      () => response.end(),
    );
    response.once('close', stop);
  }

  @Post('caption-history')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read presentation metadata for loaded local voice history rows' })
  @Responds(VoiceCaptionHistorySchema)
  @Fails({ 403: 'The voice chat is unavailable.', 503: 'Live voice is unavailable.' })
  async captionHistory(
    @Req() request: Request,
    @Body({ schema: VoiceCaptionHistoryRequestSchema }) body: z.infer<typeof VoiceCaptionHistoryRequestSchema>,
  ) {
    return await this.live.captionHistory(request, body);
  }

  @Post('debug-history')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read ephemeral voice diagnostics for an opted-in desktop launch' })
  @Responds(VoiceDebugHistorySchema)
  @Fails({ 403: 'Voice diagnostics or this voice chat are unavailable.', 503: 'Live voice is unavailable.' })
  async debugHistory(
    @Req() request: Request,
    @Body({ schema: VoiceDebugHistoryRequestSchema }) body: z.infer<typeof VoiceDebugHistoryRequestSchema>,
  ) {
    return await this.live.debugHistory(request, body);
  }
}
