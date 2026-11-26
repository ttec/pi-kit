import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import type {
  ChatRef,
  GetChatCapabilitiesCallSchema,
  GetChatHistoryCall,
  GetStoredToolOutputCall,
  SearchChatHistoryCall,
} from '@pi-kit/protocol';
import type { z } from 'zod';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import type { HistoryPrincipal } from '../peers/history-access.service';
import { ChatHistoryService } from '../threads/chat-history.service';
import { HistoryReaderService, type AdditionalHistorySource } from '../threads/history-reader.service';
import { HistorySnapshots } from '../threads/history-snapshots';
import { HistoryError } from '../threads/history-errors';
import { VoiceChatsService } from './voice-chats.service';
import { VoiceHistorySource } from './voice-history-source.service';

/** Voice composes both sources without making Threads depend on Voice. */
@Injectable()
export class VoiceHistoryReaderService {
  private readonly source: AdditionalHistorySource;
  constructor(
    private readonly work: HistoryReaderService,
    private readonly chats: VoiceChatsService,
    private readonly projects: MetaRepository,
    private readonly instances: InstanceRepository,
    snapshots: HistorySnapshots,
    source: VoiceHistorySource,
  ) {
    const history = new ChatHistoryService(snapshots, source);
    this.source = {
      authorize: async (principal, chat) => await this.authorize(principal, chat),
      get: (access, call) => history.get(access, call),
      search: (access, call) => history.search(access, call),
    };
  }
  forRequest(request: Request) {
    return this.work.forRequest(request);
  }
  capabilities(principal: HistoryPrincipal, call: z.infer<typeof GetChatCapabilitiesCallSchema>) {
    return this.work.capabilities(principal, call, true);
  }
  get(principal: HistoryPrincipal, call: GetChatHistoryCall) {
    return this.work.get(principal, call, this.source);
  }
  search(principal: HistoryPrincipal, call: SearchChatHistoryCall) {
    return this.work.search(principal, call, this.source);
  }
  toolOutput(principal: HistoryPrincipal, call: GetStoredToolOutputCall) {
    return this.work.toolOutput(principal, call);
  }
  async assertLocalWorkAccess(principal: HistoryPrincipal, chatRef: Extract<ChatRef, { type: 'work' }>): Promise<void> {
    await this.work.assertLocalWorkAccess(principal, chatRef);
  }

  private async authorize(principal: HistoryPrincipal, ref: ChatRef) {
    let actor: Awaited<ReturnType<HistoryPrincipal['authorize']>>;
    try {
      actor = await principal.authorize();
    } catch {
      throw new HistoryError('ACCESS_DENIED');
    }
    if (ref.type !== 'voice') throw new HistoryError('WRONG_CHAT_TYPE');
    if (ref.instanceId !== this.instances.instanceId) throw new HistoryError('ACCESS_DENIED');
    const chat = await this.chats.get({ instanceId: ref.instanceId, voiceChatId: ref.voiceChatId });
    if (!chat) throw new HistoryError('NOT_FOUND');
    if (!(await this.projects.listWorkspaces()).some(({ cwd }) => cwd === chat.projectRef.cwd))
      throw new HistoryError('ACCESS_DENIED');
    return { ...actor, ownerInstanceId: this.instances.instanceId };
  }
}
