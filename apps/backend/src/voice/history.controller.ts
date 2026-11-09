import { Body, Controller, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import {
  GetChatCapabilitiesCallSchema,
  GetChatCapabilitiesReplySchema,
  GetChatHistoryCallSchema,
  GetChatHistoryReplySchema,
  SearchChatHistoryCallSchema,
  SearchChatHistoryReplySchema,
  GetStoredToolOutputCallSchema,
  GetStoredToolOutputReplySchema,
} from '@pi-kit/protocol';
import { Remote, Responds } from '../contract';
import { HISTORY_APPLICATION_READER, type HistoryApplicationReader } from '../threads/history-reader.service';

@ApiTags('chat history')
@Controller('chat-history')
export class HistoryController {
  constructor(@Inject(HISTORY_APPLICATION_READER) private readonly reader: HistoryApplicationReader) {}

  @Post('capabilities')
  @HttpCode(200)
  @Remote()
  @ApiOperation({ summary: 'Read authenticated owner history capabilities' })
  @Responds(GetChatCapabilitiesReplySchema)
  capabilities(
    @Req() request: Request,
    @Body({ schema: GetChatCapabilitiesCallSchema }) body: z.infer<typeof GetChatCapabilitiesCallSchema>,
  ): Promise<z.infer<typeof GetChatCapabilitiesReplySchema>> {
    return this.reader.capabilities(this.reader.forRequest(request), body);
  }

  @Post('read')
  @HttpCode(200)
  @Remote()
  @ApiOperation({ summary: 'Read a bounded page of the selected chat branch' })
  @Responds(GetChatHistoryReplySchema)
  read(
    @Req() request: Request,
    @Body({ schema: GetChatHistoryCallSchema }) body: z.infer<typeof GetChatHistoryCallSchema>,
  ): Promise<z.infer<typeof GetChatHistoryReplySchema>> {
    return this.reader.get(this.reader.forRequest(request), body);
  }

  @Post('search')
  @HttpCode(200)
  @Remote()
  @ApiOperation({ summary: 'Search visible text in the selected chat branch' })
  @Responds(SearchChatHistoryReplySchema)
  search(
    @Req() request: Request,
    @Body({ schema: SearchChatHistoryCallSchema }) body: z.infer<typeof SearchChatHistoryCallSchema>,
  ): Promise<z.infer<typeof SearchChatHistoryReplySchema>> {
    return this.reader.search(this.reader.forRequest(request), body);
  }

  @Post('tool-output')
  @HttpCode(200)
  @Remote()
  @ApiOperation({ summary: 'Read saved tool output without executing a tool' })
  @Responds(GetStoredToolOutputReplySchema)
  toolOutput(
    @Req() request: Request,
    @Body({ schema: GetStoredToolOutputCallSchema }) body: z.infer<typeof GetStoredToolOutputCallSchema>,
  ): Promise<z.infer<typeof GetStoredToolOutputReplySchema>> {
    return this.reader.toolOutput(this.reader.forRequest(request), body);
  }
}
