import { ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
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
  VOICE_CONTRACT_HASHES,
  VoiceContextFreeErrorSchema,
  type GetChatHistoryCall,
  type GetChatHistoryReply,
  type SearchChatHistoryCall,
  type SearchChatHistoryReply,
  type GetStoredToolOutputCall,
  type GetStoredToolOutputReply,
  type VoiceCapabilities,
  type ChatRef,
  type HistoryPage,
  type SearchPage,
} from '@pi-kit/protocol';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { HistoryAccessService, type HistoryPrincipal } from '../peers/history-access.service';
import { PeerProxy } from '../peers/peer-proxy';
import { ChatHistoryService } from './chat-history.service';
import { StoredToolOutputService } from './stored-tool-output.service';
import { ThreadsService } from './threads.service';
import { HistoryError } from './history-errors';
import type { HistoryAccess } from './history-snapshots';
import type { PiSessionEntry } from '@pi-kit/pi-adapter';

const operations = ['getChatCapabilities', 'getChatHistory', 'searchChatHistory', 'getStoredToolOutput'] as const;
const contracts = VOICE_CONTRACT_HASHES.filter((contract) => contract.name === 'C-0' || contract.name === 'C-H');

/** Composed by the owning domain; routing and peer verification remain in this application reader. */
export interface AdditionalHistorySource {
  authorize(principal: HistoryPrincipal, chat: ChatRef): ReturnType<HistoryAccess['authorize']>;
  get(access: HistoryAccess, call: GetChatHistoryCall): Promise<HistoryPage>;
  search(access: HistoryAccess, call: SearchChatHistoryCall): Promise<SearchPage>;
}
export const HISTORY_APPLICATION_READER = Symbol('HISTORY_APPLICATION_READER');
export type HistoryApplicationReader = Pick<
  HistoryReaderService,
  'forRequest' | 'capabilities' | 'get' | 'search' | 'toolOutput'
>;

class HistoryBoundaryError extends Error {
  constructor(readonly code: 'UNSUPPORTED_VERSION' | 'INSTANCE_UNAVAILABLE' | 'ACCESS_DENIED') {
    super(
      {
        UNSUPPORTED_VERSION: 'This environment does not provide compatible history operations.',
        INSTANCE_UNAVAILABLE: 'The selected environment did not provide a verified history reply.',
        ACCESS_DENIED: 'You do not have access to this chat history.',
      }[code],
    );
  }
}

/** The narrow application reader shared by HTTP and future plugin composition. */
@Injectable()
export class HistoryReaderService {
  constructor(
    private readonly identities: HistoryAccessService,
    private readonly instances: InstanceRepository,
    private readonly projects: MetaRepository,
    private readonly threads: ThreadsService,
    private readonly history: ChatHistoryService<PiSessionEntry>,
    private readonly tools: StoredToolOutputService,
    private readonly peers: PeerProxy,
  ) {}

  forRequest(request: Request): HistoryPrincipal {
    return this.identities.forRequest(request);
  }

  capabilities(principal: HistoryPrincipal, value: z.infer<typeof GetChatCapabilitiesCallSchema>, voice = false) {
    const call = GetChatCapabilitiesCallSchema.parse(value);
    return this.reply(
      GetChatCapabilitiesReplySchema,
      call.callId,
      async () => {
        await this.current(principal);
        return {
          ownerInstanceId: this.instances.instanceId,
          contracts,
          operations: operations.map((op) => ({ op, versions: [1] })),
          historySources: voice ? ['work', 'voice'] : ['work'],
        } satisfies VoiceCapabilities;
      },
      async () => {
        await this.current(principal);
      },
    );
  }

  get(
    principal: HistoryPrincipal,
    value: GetChatHistoryCall,
    source?: AdditionalHistorySource,
  ): Promise<GetChatHistoryReply> {
    const call = GetChatHistoryCallSchema.parse(value);
    return this.read(
      principal,
      call,
      GetChatHistoryReplySchema,
      'read',
      (access) =>
        call.params.chatRef.type === 'voice' && source ? source.get(access, call) : this.history.get(access, call),
      source,
    );
  }

  search(
    principal: HistoryPrincipal,
    value: SearchChatHistoryCall,
    source?: AdditionalHistorySource,
  ): Promise<SearchChatHistoryReply> {
    const call = SearchChatHistoryCallSchema.parse(value);
    return this.read(
      principal,
      call,
      SearchChatHistoryReplySchema,
      'search',
      (access) =>
        call.params.chatRef.type === 'voice' && source
          ? source.search(access, call)
          : this.history.search(access, call),
      source,
    );
  }

  toolOutput(principal: HistoryPrincipal, value: GetStoredToolOutputCall): Promise<GetStoredToolOutputReply> {
    const call = GetStoredToolOutputCallSchema.parse(value);
    return this.read(principal, call, GetStoredToolOutputReplySchema, 'tool-output', (access) =>
      this.tools.get(access, call),
    );
  }

  async assertLocalWorkAccess(principal: HistoryPrincipal, chatRef: Extract<ChatRef, { type: 'work' }>): Promise<void> {
    await this.access(principal).authorize(chatRef);
  }

  private async current(principal: HistoryPrincipal) {
    try {
      return await principal.authorize();
    } catch {
      throw new HistoryError('ACCESS_DENIED');
    }
  }

  private access(principal: HistoryPrincipal, source?: AdditionalHistorySource): HistoryAccess {
    return {
      authorize: async (chatRef) => {
        const actor = await this.current(principal);
        if (chatRef.instanceId !== this.instances.instanceId) throw new HistoryError('ACCESS_DENIED');
        if (chatRef.type === 'voice' && source) return source.authorize(principal, chatRef);
        if (chatRef.type !== 'work') throw new HistoryError('WRONG_CHAT_TYPE');
        let project: string;
        try {
          project = await this.threads.projectOf(chatRef.threadId);
        } catch (error) {
          if (error instanceof NotFoundException) throw new HistoryError('NOT_FOUND');
          throw error;
        }
        if (!(await this.projects.listWorkspaces()).some(({ cwd }) => cwd === project))
          throw new HistoryError('ACCESS_DENIED');
        return { ...actor, ownerInstanceId: this.instances.instanceId };
      },
    };
  }

  private async read<Reply extends GetChatHistoryReply | SearchChatHistoryReply | GetStoredToolOutputReply>(
    principal: HistoryPrincipal,
    call: GetChatHistoryCall | SearchChatHistoryCall | GetStoredToolOutputCall,
    schema: z.ZodType<Reply>,
    operation: 'read' | 'search' | 'tool-output',
    local: (access: HistoryAccess) => Promise<unknown>,
    source?: AdditionalHistorySource,
  ): Promise<Reply> {
    if (call.params.chatRef.instanceId === this.instances.instanceId)
      return this.reply(
        schema,
        call.callId,
        () => local(this.access(principal, source)),
        async () => {
          await this.access(principal, source).authorize(call.params.chatRef);
        },
      );
    try {
      const actor = await this.current(principal);
      if (!actor.relayAllowed) throw new HistoryError('ACCESS_DENIED');
      const assertCurrent = async () => {
        const current = await this.current(principal);
        if (
          current.principalId !== actor.principalId ||
          current.connectionId !== actor.connectionId ||
          !current.relayAllowed
        )
          throw new HistoryError('ACCESS_DENIED');
      };
      const owner = call.params.chatRef.instanceId;
      const capabilityCall = GetChatCapabilitiesCallSchema.parse({
        v: 1,
        callId: randomUUID(),
        op: 'getChatCapabilities',
        params: {},
      });
      const capability = await this.remote(
        owner,
        actor.deviceId,
        'capabilities',
        capabilityCall,
        assertCurrent,
        principal.signal,
      );
      const parsed = GetChatCapabilitiesReplySchema.safeParse(capability);
      if (!parsed.success || parsed.data.callId !== capabilityCall.callId)
        throw new HistoryBoundaryError('INSTANCE_UNAVAILABLE');
      if (!parsed.data.ok) return schema.parse({ ...parsed.data, callId: call.callId });
      const evidence = parsed.data.result;
      if (evidence.ownerInstanceId !== owner) throw new HistoryError('ACCESS_DENIED');
      if (
        !contracts.every((expected) =>
          evidence.contracts.some(
            (entry) =>
              entry.name === expected.name && entry.version === expected.version && entry.sha256 === expected.sha256,
          ),
        ) ||
        !evidence.operations.some((entry) => entry.op === call.op && entry.versions.includes(1)) ||
        !evidence.historySources.includes(call.params.chatRef.type)
      )
        throw new HistoryBoundaryError('UNSUPPORTED_VERSION');
      await assertCurrent();
      const response = schema.safeParse(
        await this.remote(owner, actor.deviceId, operation, call, assertCurrent, principal.signal),
      );
      if (!response.success) throw new HistoryBoundaryError('INSTANCE_UNAVAILABLE');
      // Inspect only after the exact operation schema has accepted the remote boundary.
      const envelope = response.data;
      if (envelope.callId !== call.callId) throw new HistoryBoundaryError('INSTANCE_UNAVAILABLE');
      if (envelope.ok && JSON.stringify(envelope.result.chatRef) !== JSON.stringify(call.params.chatRef))
        throw new HistoryError('ACCESS_DENIED');
      if (
        envelope.ok &&
        call.op === 'getStoredToolOutput' &&
        (!('entryId' in envelope.result) || envelope.result.entryId !== call.params.entryId)
      )
        throw new HistoryError('ACCESS_DENIED');
      await assertCurrent();
      return response.data;
    } catch (error) {
      return this.failure(schema, call.callId, error);
    }
  }

  private async remote(
    owner: string,
    deviceId: string | undefined,
    operation: 'capabilities' | 'read' | 'search' | 'tool-output',
    value: unknown,
    assertCurrent: () => void | Promise<void>,
    signal?: AbortSignal,
  ) {
    let response: { status: number; value: unknown };
    try {
      response = await this.peers.history(owner, deviceId, operation, value, assertCurrent, signal);
    } catch (error) {
      await assertCurrent();
      if (error instanceof HistoryError) throw error;
      if (error instanceof ForbiddenException || error instanceof UnauthorizedException)
        throw new HistoryError('ACCESS_DENIED');
      throw new HistoryBoundaryError('INSTANCE_UNAVAILABLE');
    }
    await assertCurrent();
    if (response.status === 401 || response.status === 403) throw new HistoryError('ACCESS_DENIED');
    if (response.status === 404 || response.status === 405) throw new HistoryBoundaryError('UNSUPPORTED_VERSION');
    if (response.status !== 200) throw new HistoryBoundaryError('INSTANCE_UNAVAILABLE');
    return response.value;
  }

  private async reply<Reply>(
    schema: z.ZodType<Reply>,
    callId: string,
    action: () => unknown | Promise<unknown>,
    assertCurrent: () => void | Promise<void>,
  ): Promise<Reply> {
    let result: unknown;
    try {
      result = await action();
      await assertCurrent();
    } catch (error) {
      return this.failure(schema, callId, error);
    }
    // The production serializer only logs malformed output. This parse must precede returning any bytes.
    return schema.parse({ v: 1, callId, ok: true, result });
  }

  private failure<Reply>(schema: z.ZodType<Reply>, callId: string, error: unknown): Reply {
    if (!(error instanceof HistoryError || error instanceof HistoryBoundaryError)) throw error;
    const failure = VoiceContextFreeErrorSchema.parse({
      code: error.code,
      message: error.message,
      recovery: error instanceof HistoryError ? error.recovery : 'none',
    });
    return schema.parse({ v: 1, callId, ok: false, error: failure });
  }
}
