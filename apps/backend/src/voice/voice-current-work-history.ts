import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  GetChatHistoryCallSchema,
  GetChatHistoryReplySchema,
  type GetChatHistoryReply,
  type VoiceContextFreeError,
} from '@pi-kit/protocol';
import type { VoicePluginAuthority } from '../db/voice-session.repository';
import { VoiceWorkAssignmentsRepository } from '../db/voice-work-assignments.repository';
import { VoiceWriteRejected } from '../db/voice-session-write-guard';
import { PeerProxy } from '../peers/peer-proxy';
import { HistoryError } from '../threads/history-errors';
import { VoiceHistoryReaderService } from './voice-history-reader.service';

interface CurrentWorkAccess {
  readonly authority: VoicePluginAuthority;
  readonly signal: AbortSignal;
  readonly relayAllowed: boolean;
  assertCurrent(): void;
}

/** The host selects the authorized target and commits the read immediately before publishing it to the profile. */
@Injectable()
export class VoiceCurrentWorkHistory {
  constructor(
    private readonly assignments: VoiceWorkAssignmentsRepository,
    private readonly history: VoiceHistoryReaderService,
    private readonly peers: PeerProxy,
  ) {}

  async prepare(
    access: CurrentWorkAccess,
    { callId, count }: { callId: string; count: number },
  ): Promise<() => GetChatHistoryReply | Promise<GetChatHistoryReply>> {
    const failure = (code: VoiceContextFreeError['code'], message: string): GetChatHistoryReply =>
      GetChatHistoryReplySchema.parse({ v: 1, callId, ok: false, error: { code, message, recovery: 'none' } });
    const source = access.authority.session.voiceChatRef;
    const deny = () => failure('ACCESS_DENIED', 'The selected work chat is no longer available to this session.');
    const checkLease = () => {
      access.signal.throwIfAborted();
      access.assertCurrent();
    };

    let target: Awaited<ReturnType<VoiceWorkAssignmentsRepository['current']>>;
    try {
      checkLease();
      target = await this.assignments.current(source);
    } catch (error) {
      if (
        error instanceof VoiceWriteRejected ||
        error instanceof HistoryError ||
        error instanceof ForbiddenException ||
        access.signal.aborted
      )
        return deny;
      return () => failure('STORAGE_FAILED', 'The selected work chat could not be loaded.');
    }
    if (!target) return () => failure('NOT_FOUND', 'Select a work chat to read its history.');
    const { chatRef } = target.chat;
    let checkPeer: (() => Promise<void>) | undefined;
    if (chatRef.instanceId !== source.instanceId) {
      if (!access.relayAllowed) return deny;
      try {
        checkPeer = await this.peers.pinHistoryOwner(chatRef.instanceId);
      } catch {
        return deny;
      }
    }

    const checkSelection = async () => {
      checkLease();
      await checkPeer?.();
      const selected = (await this.assignments.current(source))?.chat.chatRef;
      if (selected?.instanceId !== chatRef.instanceId || selected.threadId !== chatRef.threadId)
        throw new HistoryError('ACCESS_DENIED');
    };
    const { session, surfaceId } = access.authority;
    const call = GetChatHistoryCallSchema.parse({
      v: 1,
      op: 'getChatHistory',
      callId,
      params: { chatRef, selection: { kind: 'latest', count } },
    });
    const principal = {
      signal: access.signal,
      authorize: async () => {
        checkLease();
        await checkPeer?.();
        return {
          principalId: 'voice:' + session.sessionId,
          connectionId: JSON.stringify([surfaceId, session.sessionId, session.generation]),
          relayAllowed: access.relayAllowed,
        };
      },
    };
    let reply: GetChatHistoryReply;
    try {
      reply = await this.history.get(principal, call);
    } catch {
      return () => failure('INSTANCE_UNAVAILABLE', 'The selected work history is unavailable.');
    }
    if (reply.callId !== callId) return deny;
    if (!reply.ok) return () => reply;
    if (
      reply.result.chatRef.type !== 'work' ||
      reply.result.chatRef.instanceId !== chatRef.instanceId ||
      reply.result.chatRef.threadId !== chatRef.threadId
    )
      return deny;

    return async () => {
      try {
        await this.assignments.record(access.authority, target.chat, 'read', async () => {
          if (checkPeer) await checkSelection();
          else await this.history.assertLocalWorkAccess(principal, chatRef);
        });
        return reply;
      } catch (error) {
        if (error instanceof HistoryError) return failure(error.code, error.message);
        if (error instanceof VoiceWriteRejected || error instanceof ForbiddenException || access.signal.aborted)
          return deny();
        return failure('STORAGE_FAILED', 'The selected work read could not be recorded.');
      }
    };
  }
}
