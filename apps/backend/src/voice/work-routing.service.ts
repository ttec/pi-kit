import { createHash, randomUUID } from 'node:crypto';
import { ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import {
  CreateWorkChatCallSchema,
  CreateWorkChatReplySchema,
  FindChatsCallSchema,
  FindChatsReplySchema,
  FindInstancesCallSchema,
  FindInstancesReplySchema,
  FindProjectsCallSchema,
  FindProjectsReplySchema,
  GetChatStatusCallSchema,
  GetChatStatusReplySchema,
  ListInstancesCallSchema,
  ListInstancesReplySchema,
  ListWorkModelsCallSchema,
  ListWorkModelsReplySchema,
  ListWorkingChatsCallSchema,
  ListWorkingChatsReplySchema,
  SetCurrentChatCallSchema,
  SetCurrentChatReplySchema,
  VOICE_ROUTING_LIMITS,
  VoiceContextFreeErrorSchema,
  VoiceWorkAssignmentSchema,
  compareVoiceDateTimes,
  redactText,
  type ProjectRef,
  type VoiceChatRef,
  type ThreadRef,
  type VoiceWorkAssignment,
  type VoiceProfileWorkTargetUpdate,
} from '@pi-kit/protocol';
import { Subject } from 'rxjs';
import { z } from 'zod';
import { WorkDeliveryHost } from '../agui/work-delivery-host';
import { WorkDeliveryService } from '../agui/work-delivery.service';
import { HistoryMetadataRepository } from '../db/history-metadata.repository';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { PeersRepository } from '../db/peers.repository';
import { RedactionService } from '../db/redaction.service';
import { VoiceHistoryRepository } from '../db/voice-history.repository';
import { WorkDeliveryRejected } from '../db/work-deliveries.schema';
import type { VoicePluginAuthority } from '../db/voice-session.repository';
import { VoiceSessionRepository } from '../db/voice-session.repository';
import { VoiceWriteRejected } from '../db/voice-session-write-guard';
import { VoiceWorkAssignmentsRepository } from '../db/voice-work-assignments.repository';
import { HISTORY_CURSOR_PLACEHOLDER, HistoryCursorStore } from '../threads/history-cursors';
import { HistoryError } from '../threads/history-errors';
import { ThreadsService } from '../threads/threads.service';
import { foldUnicodeCase } from '../threads/unicode-case-folding';
import { VoiceChatsService } from './voice-chats.service';
import { WorkChatCreationError, WorkChatCreationService } from './work-chat-creation.service';

const callSchema = z.discriminatedUnion('op', [
  ListInstancesCallSchema,
  FindInstancesCallSchema,
  FindProjectsCallSchema,
  FindChatsCallSchema,
  ListWorkingChatsCallSchema,
  SetCurrentChatCallSchema,
  GetChatStatusCallSchema,
  ListWorkModelsCallSchema,
  CreateWorkChatCallSchema,
]);
const replies = {
  listInstances: ListInstancesReplySchema,
  findInstances: FindInstancesReplySchema,
  findProjects: FindProjectsReplySchema,
  findChats: FindChatsReplySchema,
  listWorkingChats: ListWorkingChatsReplySchema,
  setCurrentChat: SetCurrentChatReplySchema,
  getChatStatus: GetChatStatusReplySchema,
  listWorkModels: ListWorkModelsReplySchema,
  createWorkChat: CreateWorkChatReplySchema,
};

export type RoutingCall = z.output<typeof callSchema>;
export type RoutingReply = z.output<(typeof replies)[RoutingCall['op']]>;
type RoutingErrorCode = z.output<typeof VoiceContextFreeErrorSchema>['code'];
type ChatHit = Extract<z.output<typeof FindChatsReplySchema>, { ok: true }>['result']['items'][number];
type WorkChat = VoiceWorkAssignment['chat'];
type RoutingSuccess = Extract<RoutingReply, { ok: true }>['result'];

/** Created by an authenticated adapter. Call arguments never confer this authority. */
export interface WorkRoutingContext {
  readonly principalId: string;
  readonly connectionId: string;
  readonly source?: VoiceChatRef;
  readonly live?: VoicePluginAuthority;
  readonly allowRemote?: boolean;
  readonly includeArchivedWork?: boolean;
  readonly selectionOrigin?: 'ui' | 'model';
  readonly selectionRecorded?: () => void | Promise<void>;
  readonly deviceId?: string;
  assertCurrent(): void | Promise<void>;
  remote?(instanceId: string, call: RoutingCall): Promise<unknown>;
}

class RoutingError extends Error {
  constructor(
    readonly code: RoutingErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function matches(query: string | undefined, ...values: (string | undefined)[]): boolean {
  return (
    query === undefined || values.some((value) => value && foldUnicodeCase(value.normalize('NFC')).includes(query))
  );
}

function folded(query: string | undefined) {
  return query === undefined ? undefined : foldUnicodeCase(query);
}

function sameSource(first: VoiceChatRef, second: VoiceChatRef): boolean {
  return first.instanceId === second.instanceId && first.voiceChatId === second.voiceChatId;
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

const inactiveMs = VOICE_ROUTING_LIMITS.inactiveAfterDays * 24 * 60 * 60 * 1000;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const parsedEnvelope = z.object({ callId: z.uuid(), op: z.keyof(z.object(replies)) });

@Injectable()
export class WorkRoutingService {
  private cursors?: HistoryCursorStore;
  private readonly targetChanges = new Subject<{ source: VoiceChatRef; target: VoiceProfileWorkTargetUpdate }>();
  readonly targetChanges$ = this.targetChanges.asObservable();

  constructor(
    private readonly instance: InstanceRepository,
    private readonly peers: PeersRepository,
    private readonly meta: MetaRepository,
    private readonly threads: ThreadsService,
    private readonly voiceChats: VoiceChatsService,
    private readonly sessions: VoiceSessionRepository,
    private readonly assignments: VoiceWorkAssignmentsRepository,
    private readonly cursorMetadata: HistoryMetadataRepository,
    private readonly creation: WorkChatCreationService,
    @Optional() private readonly history?: VoiceHistoryRepository,
    @Optional() private readonly redaction?: RedactionService,
    @Optional() private readonly delivery?: WorkDeliveryService,
    @Optional() private readonly deliveryHost?: WorkDeliveryHost,
  ) {}

  async execute(value: unknown, context: WorkRoutingContext): Promise<RoutingReply> {
    const envelope = parsedEnvelope.parse(value);
    const parser = replies[envelope.op];
    try {
      await this.assertAccess(context);
      const parsed = callSchema.safeParse(value);
      if (!parsed.success) throw new RoutingError('INVALID_ARGUMENT', 'Check the work routing arguments.');
      const result = await this.route(parsed.data, context);
      await this.assertAccess(context);
      const reply = { v: 1, callId: envelope.callId, ok: true, result };
      if (bytes(reply) > VOICE_ROUTING_LIMITS.controlBytes)
        throw new RoutingError('HISTORY_LIMIT_EXCEEDED', 'Narrow the search to fit the result limit.');
      return parser.parse(reply);
    } catch (error) {
      const failure = this.failure(error);
      return parser.parse({ v: 1, callId: envelope.callId, ok: false, error: failure });
    }
  }

  async recordRead(context: WorkRoutingContext, target: ThreadRef): Promise<void> {
    const authority = await this.selectionAuthority(context);
    const current = await this.targetAccess(target, context);
    const chat = await this.resolveWorkChat(target, context);
    await this.assignments.record(authority, chat, 'read', current);
  }

  async currentTargetRevision(source: VoiceChatRef): Promise<string> {
    const current = await this.assignments.current(source);
    return createHash('sha256')
      .update(JSON.stringify(current ? [current.chat.chatRef, await this.assignments.selectionRevision(source)] : null))
      .digest('hex');
  }

  async currentLocalTarget(source: VoiceChatRef): Promise<ThreadRef | undefined> {
    const ref = (await this.assignments.current(source))?.chat.chatRef;
    if (ref?.instanceId !== source.instanceId) return undefined;
    return { instanceId: ref.instanceId, threadId: ref.threadId };
  }

  private async route(call: RoutingCall, context: WorkRoutingContext): Promise<RoutingSuccess> {
    const local = this.instance.instanceId;
    switch (call.op) {
      case 'listInstances':
      case 'findInstances': {
        const query = folded(call.op === 'findInstances' ? call.params.query : undefined);
        const owners = [await this.instance.identity()];
        for (const peer of await this.peers.list()) {
          if (await this.peerAllowed(peer.identity.instanceId, context)) owners.push(peer.identity);
        }
        const items = owners
          .filter((owner) => matches(query, owner.name))
          .map(({ instanceId, name }) => ({ instanceId, name }));
        return await this.page(call, context, local, items, (item) => item.instanceId, query);
      }
      case 'findProjects': {
        const owner = call.params.instanceId ?? context.source?.instanceId ?? local;
        if (owner !== local) return this.remoteResult(owner, call, context);
        const query = folded(call.params.query);
        const { name: instanceName } = await this.instance.identity();
        const items = (await this.meta.listWorkspaces())
          .filter((project) => matches(query, project.name))
          .map(({ cwd, name }) => ({ projectRef: { instanceId: local, cwd }, instanceName, name }));
        return await this.page(call, context, owner, items, (item) => item.projectRef.cwd, query);
      }
      case 'findChats':
        return this.findChats(call, context);
      case 'listWorkingChats':
        return this.listAssignments(call, context);
      case 'setCurrentChat': {
        const authority = await this.selectionAuthority(context);
        const { threadRef } = call.params;
        const current = await this.targetAccess(threadRef, context);
        const source = authority.session.voiceChatRef;
        const previous = (await this.assignments.current(source))?.chat;
        const revision = await this.currentTargetRevision(source);
        const chat = await this.resolveWorkChat(threadRef, context);
        const assertSelection = async () => {
          await current();
          if ((await this.currentTargetRevision(source)) !== revision) throw this.targetUnavailable();
        };
        await assertSelection();
        if (previous?.chatRef.instanceId === threadRef.instanceId && previous.chatRef.threadId === threadRef.threadId) {
          await context.selectionRecorded?.();
          return { threadRef };
        }
        const patterns = (await this.redaction?.extraPatterns()) ?? [];
        const safeTitle = (value: string) => redactText(value, patterns).text.slice(0, 200);
        const target = {
          title: safeTitle(chat.title),
          project: safeTitle(chat.projectName),
          origin: context.selectionOrigin ?? 'ui',
        } as const;
        await this.assignments.record(authority, chat, 'select', assertSelection, async (connection) => {
          await this.history?.appendWorkTargetChange(connection, authority, {
            ...(previous ? { previous: safeTitle(previous.title) } : {}),
            next: target.title,
            origin: target.origin,
          });
          await context.selectionRecorded?.();
        });
        this.targetChanges.next({ source, target });
        return { threadRef };
      }
      case 'getChatStatus': {
        const { chatRef } = call.params;
        if (chatRef.instanceId !== local) return this.remoteChatStatus(call, context);
        if (chatRef.type === 'work') {
          const target = await this.threads.voiceWorkChat(chatRef.threadId);
          if (target) {
            await this.requireProject({ instanceId: local, cwd: target.cwd });
            return { chatRef, status: target.status };
          }
        } else if (await this.voiceChats.get(chatRef)) {
          return { chatRef, status: await this.voiceStatus(chatRef) };
        }
        throw this.targetUnavailable();
      }
      case 'listWorkModels':
        if (call.params.projectRef.instanceId !== local) {
          const result = await this.remoteResult(call.params.projectRef.instanceId, call, context);
          if (result.projectRef.cwd !== call.params.projectRef.cwd)
            throw new RoutingError('INSTANCE_UNAVAILABLE', 'The model catalog belongs to another project.');
          return result;
        }
        await this.requireProject(call.params.projectRef);
        return this.models(call.params.projectRef, call.params.query, context);
      case 'createWorkChat':
        return await this.creation.create(call.params, context);
    }
  }

  private async findChats(
    call: Extract<RoutingCall, { op: 'findChats' }>,
    context: WorkRoutingContext,
  ): Promise<Extract<z.output<typeof FindChatsReplySchema>, { ok: true }>['result']> {
    const { instanceId, projectRef, scope, type } = call.params;
    const local = this.instance.instanceId;
    const owner = projectRef?.instanceId ?? instanceId ?? context.source?.instanceId ?? local;
    const project = scope === 'project' ? (projectRef ?? (await this.sourceChat(context)).projectRef) : undefined;
    if (project && project.instanceId !== owner)
      throw new RoutingError('INVALID_ARGUMENT', 'Select a registered project on the requested instance.');
    if (owner !== local) {
      const result = await this.remoteResult(
        owner,
        { ...call, params: { ...call.params, instanceId: owner } },
        context,
      );
      if (
        result.items.some(
          (item) => (project && item.projectRef.cwd !== project.cwd) || (type && item.chatRef.type !== type),
        )
      )
        throw new RoutingError('INSTANCE_UNAVAILABLE', 'The instance returned chats outside the requested scope.');
      return result;
    }
    if (project) await this.requireProject(project);
    const projects = new Map((await this.meta.listWorkspaces()).map(({ cwd, name }) => [cwd, name]));
    const instanceName = (await this.instance.identity()).name;
    const query = folded(call.params.query);
    const hits: ChatHit[] = [];
    if (type !== 'voice') {
      for (const thread of await this.threads.voiceWorkChats(project?.cwd, context.includeArchivedWork)) {
        const projectName = projects.get(thread.cwd);
        if (projectName === undefined || !matches(query, thread.title, thread.summary ?? undefined)) continue;
        hits.push({
          chatRef: { type: 'work', instanceId: owner, threadId: thread.id },
          status: thread.status,
          projectRef: { instanceId: owner, cwd: thread.cwd },
          instanceName,
          projectName,
          title: thread.title,
          ...(thread.summary ? { summary: thread.summary } : {}),
        });
      }
    }
    if (type !== 'work') {
      for (const chat of await this.voiceChats.list(project?.cwd)) {
        const projectName = projects.get(chat.projectRef.cwd);
        if (projectName === undefined || !matches(query, chat.title)) continue;
        hits.push({
          chatRef: { type: 'voice', ...chat.voiceChatRef },
          status: await this.voiceStatus(chat.voiceChatRef),
          projectRef: chat.projectRef,
          instanceName,
          projectName,
          title: chat.title,
        });
      }
    }
    return await this.page(call, context, owner, hits, (item) => item.chatRef, query, project);
  }

  private async voiceStatus(ref: VoiceChatRef) {
    const state = (await this.sessions.status(ref))?.state;
    return {
      type: 'voice',
      state: state === 'starting' || state === 'connected' || state === 'ending' ? state : 'inactive',
    } as const;
  }

  private async listAssignments(
    call: Extract<RoutingCall, { op: 'listWorkingChats' }>,
    context: WorkRoutingContext,
  ): Promise<Extract<z.output<typeof ListWorkingChatsReplySchema>, { ok: true }>['result']> {
    const { filter, sourceVoiceChatRef } = call.params;
    const source = (await this.sourceChat(context)).voiceChatRef;
    if (sourceVoiceChatRef && !sameSource(source, sourceVoiceChatRef))
      throw new RoutingError('ACCESS_DENIED', 'Open the saved voice chat to read its work assignments.');
    const current = Date.now();
    const items: VoiceWorkAssignment[] = [];
    for (const saved of await this.assignmentActivity(source, context)) {
      const { chatRef } = saved.chat;
      let status: WorkChat['status'] | undefined;
      if (chatRef.instanceId === this.instance.instanceId) {
        const target = await this.threads.voiceWorkChat(chatRef.threadId);
        if (target && (await this.meta.listWorkspaces()).some(({ cwd }) => cwd === target.cwd)) status = target.status;
      } else {
        try {
          const result = await this.remoteChatStatus(
            { v: 1, callId: randomUUID(), op: 'getChatStatus', params: { chatRef } },
            context,
          );
          if (result.status.type === 'work') status = result.status;
        } catch (error) {
          if (saved.isCurrent && filter !== 'inactive') throw error;
          if (
            !(error instanceof RoutingError) ||
            !['INSTANCE_UNAVAILABLE', 'NOT_FOUND', 'ACCESS_DENIED'].includes(error.code)
          )
            throw error;
        }
      }
      if (!status) {
        if (saved.isCurrent && filter !== 'inactive') throw this.targetUnavailable();
        continue;
      }
      const inactive =
        !saved.isCurrent &&
        !status.runActive &&
        !status.queuedCount &&
        current - Date.parse(saved.lastSuccessfulAction.at) >= inactiveMs;
      if (filter === 'all' || inactive === (filter === 'inactive')) {
        items.push({ ...saved, chat: { ...saved.chat, status } });
      }
    }
    const visible: typeof items = [];
    for (const item of items) {
      const {
        isCurrent,
        chat: { chatRef },
      } = item;
      if (chatRef.instanceId === this.instance.instanceId || (await this.peerAllowed(chatRef.instanceId, context)))
        visible.push(item);
      else if (isCurrent) throw new RoutingError('ACCESS_DENIED', 'The selected instance is no longer available.');
    }
    return await this.page(call, context, source.instanceId, visible, (item) => item.chat.chatRef, undefined, source);
  }

  private async assignmentActivity(source: VoiceChatRef, context: WorkRoutingContext): Promise<VoiceWorkAssignment[]> {
    const saved = await this.assignments.list(source);
    const capability = this.deliveryHost?.capability();
    if (!this.history || !this.redaction || !this.delivery || capability?.state !== 'ready') return saved;

    const key = ({ instanceId, threadId }: ThreadRef) => JSON.stringify([instanceId, threadId]);
    const activity = new Map(saved.map((assignment) => [key(assignment.chat.chatRef), assignment]));
    const delegated = new Set<string>();
    for (const item of await this.history.handoffs(source)) {
      await this.assertAccess(context);
      if (!item.handoff || !item.timestamp) continue;
      const { threadRef, requestId } = item.handoff;
      const target = key(threadRef);
      if (delegated.has(target)) continue;
      try {
        const receipt = await this.delivery.senderStatus(requestId, threadRef);
        const at = receipt.status === 'queued' || receipt.status === 'submitted' ? item.timestamp : undefined;
        if (!at) continue;
        delegated.add(target);
        const assignment = activity.get(target);
        const chat = assignment?.chat ?? (await this.resolveWorkChat(threadRef, context));
        const lastSuccessfulAction =
          assignment && compareVoiceDateTimes(assignment.lastSuccessfulAction.at, at) >= 0
            ? assignment.lastSuccessfulAction
            : { kind: 'handoff' as const, at };
        const result = VoiceWorkAssignmentSchema.safeParse({
          chat,
          use: 'delegated',
          isCurrent: assignment?.isCurrent ?? false,
          lastSuccessfulAction,
          lastHandoff: { requestId, text: redactText(item.text, this.redaction.extraPatterns()).text, at },
        });
        if (result.success) activity.set(target, result.data);
      } catch (error) {
        if (
          !(error instanceof WorkDeliveryRejected) &&
          (!(error instanceof RoutingError) ||
            !['INSTANCE_UNAVAILABLE', 'NOT_FOUND', 'ACCESS_DENIED'].includes(error.code))
        )
          throw error;
      }
    }
    return [...activity.values()];
  }

  private async resolveWorkChat(target: ThreadRef, context: WorkRoutingContext): Promise<WorkChat> {
    await this.assertAccess(context, target.instanceId);
    if (target.instanceId === this.instance.instanceId) {
      const thread = await this.threads.voiceWorkChat(target.threadId);
      if (!thread) throw this.targetUnavailable();
      const projectRef = { instanceId: target.instanceId, cwd: thread.cwd };
      const project = await this.requireProject(projectRef);
      return {
        chatRef: { type: 'work', ...target },
        projectRef,
        instanceName: (await this.instance.identity()).name,
        projectName: project.name,
        title: thread.title,
        status: thread.status,
        ...(thread.summary ? { summary: thread.summary } : {}),
      };
    }
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.remoteResult(
        target.instanceId,
        {
          v: 1,
          callId: randomUUID(),
          op: 'findChats',
          params: { instanceId: target.instanceId, type: 'work', scope: 'allProjects', ...(cursor ? { cursor } : {}) },
        },
        context,
      );
      for (const item of result.items) {
        if (
          item.chatRef.type === 'work' &&
          item.status.type === 'work' &&
          item.chatRef.instanceId === target.instanceId &&
          item.chatRef.threadId === target.threadId
        ) {
          return { ...item, chatRef: item.chatRef, status: item.status };
        }
      }
      cursor = result.nextCursor;
      if (!cursor) throw this.targetUnavailable();
    }
    throw new RoutingError(
      'HISTORY_LIMIT_EXCEEDED',
      'The target could not be verified within the owner catalog limit.',
    );
  }

  private async selectionAuthority(context: WorkRoutingContext): Promise<VoicePluginAuthority> {
    const source = (await this.sourceChat(context)).voiceChatRef;
    if (!context.live || !sameSource(context.live.session.voiceChatRef, source))
      throw new RoutingError('SESSION_STALE', 'Start or resume this voice chat before selecting a work target.');
    return context.live;
  }

  private async sourceChat(context: WorkRoutingContext) {
    const chat = context.source && (await this.voiceChats.get(context.source));
    if (!chat) throw new RoutingError('NOT_FOUND', 'Open a saved voice chat to use its project or assignments.');
    return chat;
  }

  private async requireProject(ref: ProjectRef) {
    const project =
      ref.instanceId === this.instance.instanceId &&
      (await this.meta.listWorkspaces()).find(({ cwd }) => cwd === ref.cwd);
    if (!project) throw new RoutingError('NOT_FOUND', 'The project is no longer registered on the owner.');
    return project;
  }

  private async models(projectRef: ProjectRef, query: string | undefined, context: WorkRoutingContext) {
    const catalog = await this.threads.voiceWorkModels(projectRef.cwd);
    await this.assertAccess(context);
    await this.requireProject(projectRef);
    const search = folded(query);
    return {
      projectRef,
      models: catalog.filter(({ model, name }: { model: { provider: string; id: string }; name: string }) =>
        matches(search, model.provider, model.id, name),
      ),
    };
  }

  private async peerAllowed(owner: string, context: WorkRoutingContext): Promise<boolean> {
    if (!context.allowRemote) return false;
    const peer = await this.peers.get(owner);
    return (
      peer?.state === 'active' &&
      (context.deviceId === undefined ||
        (peer.remoteAllowRelay && peer.shareDevices && (await this.peers.deviceAllowed(context.deviceId, owner))))
    );
  }

  private async assertAccess(context: WorkRoutingContext, owner = this.instance.instanceId): Promise<void> {
    try {
      await context.assertCurrent();
    } catch {
      throw new RoutingError('ACCESS_DENIED', 'Work routing access is unavailable.');
    }
    if (owner !== this.instance.instanceId && !(await this.peerAllowed(owner, context)))
      throw new RoutingError('ACCESS_DENIED', 'This instance is no longer available to the caller.');
  }

  private async targetAccess(target: ThreadRef, context: WorkRoutingContext): Promise<() => Promise<void>> {
    const { instanceId, threadId } = target;
    await this.assertAccess(context, instanceId);
    const peer = await this.peers.get(instanceId);
    return async () => {
      await this.assertAccess(context, instanceId);
      if (instanceId === this.instance.instanceId) {
        const thread = await this.threads.voiceWorkChat(threadId);
        if (!thread) throw this.targetUnavailable();
        await this.requireProject({ instanceId, cwd: thread.cwd });
      } else {
        const current = await this.peers.get(instanceId);
        if (current?.pairId !== peer?.pairId || current?.revision !== peer?.revision)
          throw new RoutingError('ACCESS_DENIED', 'The instance connection changed.');
      }
    };
  }

  private async remoteChatStatus(call: Extract<RoutingCall, { op: 'getChatStatus' }>, context: WorkRoutingContext) {
    const requested = call.params.chatRef;
    const result = await this.remoteResult(requested.instanceId, call, context);
    const returned = result.chatRef;
    if (
      (requested.type === 'work' && (returned.type !== 'work' || returned.threadId !== requested.threadId)) ||
      (requested.type === 'voice' && (returned.type !== 'voice' || returned.voiceChatId !== requested.voiceChatId))
    )
      throw new RoutingError('INSTANCE_UNAVAILABLE', 'The owner returned a different chat.');
    return result;
  }

  private async remoteResult<Call extends RoutingCall>(
    owner: string,
    call: Call,
    context: WorkRoutingContext,
  ): Promise<Extract<z.output<(typeof replies)[Call['op']]>, { ok: true }>['result']> {
    await this.assertAccess(context, owner);
    const verified = await this.peers.get(owner);
    if (!context.remote)
      throw new RoutingError('INSTANCE_UNAVAILABLE', 'The instance has no verified work routing connection.');
    const parser = replies[call.op as Call['op']];
    let reply: unknown;
    try {
      reply = await context.remote(owner, call);
    } catch (error) {
      await this.assertAccess(context, owner);
      if (error instanceof ForbiddenException || error instanceof UnauthorizedException)
        throw new RoutingError('ACCESS_DENIED', 'The owner denied the work routing request.');
      throw new RoutingError('INSTANCE_UNAVAILABLE', 'The owner work routing connection is unavailable.');
    }
    const result = parser.safeParse(reply);
    await this.assertAccess(context, owner);
    const current = await this.peers.get(owner);
    if (current?.pairId !== verified?.pairId || current?.revision !== verified?.revision)
      throw new RoutingError('ACCESS_DENIED', 'The instance connection changed.');
    if (!result.success || result.data.callId !== call.callId)
      throw new RoutingError('INSTANCE_UNAVAILABLE', 'The instance returned an incompatible work routing reply.');
    if (!result.data.ok)
      throw new RoutingError(result.data.error.code, 'The owner could not complete the work routing operation.');
    const payload = result.data.result;
    const returnedOwners =
      'items' in payload
        ? payload.items.map((item) =>
            'projectRef' in item
              ? item.projectRef.instanceId
              : 'chat' in item
                ? item.chat.chatRef.instanceId
                : item.instanceId,
          )
        : [
            'chatRef' in payload
              ? payload.chatRef.instanceId
              : 'projectRef' in payload
                ? payload.projectRef.instanceId
                : payload.threadRef.instanceId,
          ];
    if (returnedOwners.some((actual) => actual !== owner))
      throw new RoutingError('INSTANCE_UNAVAILABLE', 'The instance reply did not match the requested owner.');
    return payload as Extract<z.output<(typeof replies)[Call['op']]>, { ok: true }>['result'];
  }

  private async page<Item>(
    call: RoutingCall & { params: { cursor?: string } },
    context: WorkRoutingContext,
    owner: string,
    items: Item[],
    key: (item: Item) => unknown,
    query?: string,
    scope?: unknown,
  ): Promise<{ items: Item[]; nextCursor?: string }> {
    await this.assertAccess(context, owner);
    const { cursor, ...params } = call.params as { cursor?: string; query?: string };
    if (params.query !== undefined) params.query = query;
    const binding = hash([context.principalId, context.connectionId, call.op, context.source, owner, params, scope]);
    const digest = hash(items.map(key));
    this.cursors ??= new HistoryCursorStore(await this.cursorMetadata.cursorSigningKey());
    const previous = cursor ? this.cursors.resolve(cursor, binding) : undefined;
    if (previous && previous.snapshot.digest !== digest)
      throw new RoutingError('CURSOR_MISMATCH', 'The work catalog changed. Start a new search.');
    let offset = previous?.offset ?? 0;
    const result: Item[] = [];
    while (offset < items.length && result.length < VOICE_ROUTING_LIMITS.pageItems) {
      result.push(items[offset]);
      const candidate = {
        v: 1,
        callId: call.callId,
        ok: true,
        result: { items: result, ...(offset + 1 < items.length ? { nextCursor: HISTORY_CURSOR_PLACEHOLDER } : {}) },
      };
      if (bytes(candidate) > VOICE_ROUTING_LIMITS.controlBytes) {
        result.pop();
        break;
      }
      offset++;
    }
    if (offset === items.length) return { items: result };
    if (!result.length)
      throw new RoutingError('HISTORY_LIMIT_EXCEEDED', 'One catalog entry exceeds the response limit.');
    const snapshot = previous?.snapshot ?? {
      principalId: context.principalId,
      binding,
      snapshotId: digest,
      identity: { session: owner },
      generation: 0,
      anchor: undefined,
      entries: items.length,
      itemCount: items.length,
      digest,
      policy: 'work-routing-v1',
    };
    return { items: result, nextCursor: this.cursors.advance(snapshot, { offset }, previous) };
  }

  private targetUnavailable(): RoutingError {
    return new RoutingError('NOT_FOUND', 'The selected chat is unavailable. Choose an accessible chat.');
  }

  private failure(error: unknown): z.output<typeof VoiceContextFreeErrorSchema> {
    if (error instanceof RoutingError || error instanceof WorkChatCreationError) {
      const { code, message } = error;
      return code === 'HISTORY_CHANGED'
        ? { code, message, recovery: 'restartHistory' }
        : { code, message, recovery: 'none' };
    }
    if (error instanceof VoiceWriteRejected)
      return {
        code: 'SESSION_STALE',
        message: 'This voice session no longer owns the action.',
        recovery: 'refreshSession',
      };
    if (error instanceof ForbiddenException || error instanceof UnauthorizedException)
      return { code: 'ACCESS_DENIED', message: 'Work routing access is unavailable.', recovery: 'none' };
    if (
      error instanceof HistoryError &&
      (error.code === 'INVALID_CURSOR' || error.code === 'CURSOR_EXPIRED' || error.code === 'CURSOR_MISMATCH')
    )
      return {
        code: error.code,
        message: 'Start a new work catalog search.',
        recovery: 'retryRead',
      };
    return { code: 'STORAGE_FAILED', message: 'The work routing operation could not be completed.', recovery: 'none' };
  }
}
