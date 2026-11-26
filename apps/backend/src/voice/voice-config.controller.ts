import { Body, Controller, Header, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  VoiceConfigClosedSchema,
  VoiceConfigHandleSchema,
  VoiceConfigOpenedSchema,
  VoiceConfigOpenSchema,
  VoiceConfigSavedSchema,
  VoiceConfigSaveSchema,
  type VoiceConfigHandle,
  type VoiceConfigOpened,
  type VoiceConfigOpen,
  type VoiceConfigSaved,
  type VoiceConfigSave,
} from '@pi-kit/protocol';
import { Fails, Responds } from '../contract';
import { VoiceConfigService } from './voice-config.service';

/** Master bearer authentication only. No configuration operation belongs to the remote route allowlist. */
@ApiTags('voice-config')
@Controller('voice-config')
export class VoiceConfigController {
  constructor(private readonly config: VoiceConfigService) {}

  @Post('open')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Open a local voice configuration editor' })
  @Responds(VoiceConfigOpenedSchema)
  @Fails({
    404: 'The local project, chat or installed editor is unavailable.',
    503: 'Configuration is not ready or the editor limit was reached.',
  })
  async open(@Body({ schema: VoiceConfigOpenSchema }) body: VoiceConfigOpen): Promise<VoiceConfigOpened> {
    return await this.config.open(body);
  }

  @Post('restore')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Restore an active local editor in this backend process' })
  @Responds(VoiceConfigOpenedSchema)
  @Fails({ 404: 'The editor expired, closed or lost local project access.', 503: 'Configuration is not ready.' })
  async restore(@Body({ schema: VoiceConfigHandleSchema }) body: VoiceConfigHandle): Promise<VoiceConfigOpened> {
    return await this.config.restore(body);
  }

  @Post('save')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Save a bound voice configuration candidate' })
  @Responds(VoiceConfigSavedSchema)
  @Fails({
    404: 'The editor expired, closed or lost local project access.',
    409: 'Another save is in progress.',
    503: 'Configuration is not ready.',
  })
  async save(@Body({ schema: VoiceConfigSaveSchema }) body: VoiceConfigSave): Promise<VoiceConfigSaved> {
    return await this.config.save(body);
  }

  @Post('close')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Durably close a local configuration editor' })
  @Responds(VoiceConfigClosedSchema)
  @Fails({ 404: 'The editor is unknown or lost local project access.', 503: 'Configuration is not ready.' })
  async close(@Body({ schema: VoiceConfigHandleSchema }) body: VoiceConfigHandle): Promise<{ closed: true }> {
    return await this.config.close(body);
  }
}
