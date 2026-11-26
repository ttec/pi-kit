import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Injectable } from '@nestjs/common';
import {
  CreateWorkChatParamsSchema,
  redact,
  type ProjectRef,
  type VoiceChatRef,
  type VoiceContextFreeError,
} from '@pi-kit/protocol';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { canonicalVoiceJson } from '../db/voice-conversation-records';
import { ThreadsService } from '../threads/threads.service';
import { VoiceChatsService } from './voice-chats.service';

export interface WorkChatCreationAuthority {
  readonly source?: VoiceChatRef;
  assertCurrent(): void | Promise<void>;
}

export class WorkChatCreationError extends Error {
  constructor(
    readonly code: VoiceContextFreeError['code'],
    message: string,
  ) {
    super(message);
  }
}

interface CreationRow {
  payload_hash: string;
  thread_id: string;
}

/** Owner-local draft creation. A result commits with its exact idempotency binding before it is returned. */
@Injectable()
export class WorkChatCreationService {
  constructor(
    private readonly database: DatabaseService,
    private readonly instance: InstanceRepository,
    private readonly meta: MetaRepository,
    private readonly threads: ThreadsRepository,
    private readonly drafts: ThreadsService,
    private readonly voiceChats: VoiceChatsService,
  ) {}

  async receipt(input: unknown, authority: WorkChatCreationAuthority): Promise<string | undefined> {
    const parsed = CreateWorkChatParamsSchema.safeParse(input);
    if (!parsed.success) throw new WorkChatCreationError('INVALID_ARGUMENT', 'Check the work chat creation arguments.');
    const { requestId, ...payload } = parsed.data;
    return await this.replay(
      (await this.source(authority)).voiceChatId,
      requestId,
      this.payloadHash(payload),
      payload.projectRef,
    );
  }

  async create(
    input: unknown,
    authority: WorkChatCreationAuthority,
    draftOptions?: { id: string; onInsert?(id: string): void | Promise<void> },
  ) {
    const parsed = CreateWorkChatParamsSchema.safeParse(input);
    if (!parsed.success) throw new WorkChatCreationError('INVALID_ARGUMENT', 'Check the work chat creation arguments.');
    const { requestId, ...payload } = parsed.data;
    const { projectRef, title, model, thinkingLevel } = payload;
    const source = await this.source(authority);
    const payloadHash = this.payloadHash(payload);
    const threadRef = (threadId: string) => ({ instanceId: projectRef.instanceId, threadId });

    const previous = await this.replay(source.voiceChatId, requestId, payloadHash, projectRef);
    if (previous) return { threadRef: threadRef(previous) };
    const project = await this.projectIdentity(projectRef);
    if (model !== undefined || thinkingLevel !== undefined)
      throw new WorkChatCreationError(
        'UNSUPPORTED_OPTION',
        'Create the work chat with project defaults and choose the model or reasoning level in that chat.',
      );

    const draft = await this.drafts.prepareVoiceWorkDraft(
      projectRef.cwd,
      draftOptions?.id ?? randomUUID(),
      title && redact(title),
    );
    const result = await this.database.durable(
      async () =>
        await this.database.db
          .transaction(async () => {
            if ((await this.source(authority)).voiceChatId !== source.voiceChatId)
              throw new WorkChatCreationError('ACCESS_DENIED', 'The source voice chat changed.');
            if ((await this.projectIdentity(projectRef)) !== project)
              throw new WorkChatCreationError('NOT_FOUND', 'The project folder changed. Choose it again.');
            const existing = await this.replay(source.voiceChatId, requestId, payloadHash, projectRef);
            if (existing) return { threadId: existing, created: false };

            await this.threads.insertDraft(draft);
            await draftOptions?.onInsert?.(draft.id);
            await this.meta.touchWorkspace(projectRef.cwd);
            await this.database.db
              .prepare('INSERT INTO voice_work_creations VALUES (?, ?, ?, ?)')
              .run(source.voiceChatId, requestId, payloadHash, draft.id);
            return { threadId: draft.id, created: true };
          })
          .immediate(),
    );
    if (result.created) this.drafts.announceVoiceWorkDraft(projectRef.cwd);
    return { threadRef: threadRef(result.threadId) };
  }

  private payloadHash(payload: object): string {
    return createHash('sha256')
      .update(canonicalVoiceJson({ v: 1, ...payload }), 'utf8')
      .digest('hex');
  }

  private async source(authority: WorkChatCreationAuthority): Promise<VoiceChatRef> {
    await authority.assertCurrent();
    const source = authority.source && (await this.voiceChats.get(authority.source));
    if (!source)
      throw new WorkChatCreationError('ACCESS_DENIED', 'Open an accessible voice chat before creating work.');
    await this.projectIdentity(source.projectRef);
    return source.voiceChatRef;
  }

  private async projectIdentity(project: ProjectRef): Promise<string> {
    if (project.instanceId !== this.instance.instanceId)
      throw new WorkChatCreationError('UNSUPPORTED_OPTION', 'Work chat creation on a paired instance is unavailable.');
    if (isAbsolute(project.cwd) && (await this.meta.listWorkspaces()).some(({ cwd }) => cwd === project.cwd)) {
      try {
        const canonical = realpathSync.native(project.cwd);
        const stat = statSync(canonical, { bigint: true });
        if (stat.isDirectory()) return [canonical, stat.dev, stat.ino].join('\0');
      } catch {
        // A registered path may have disappeared since discovery.
      }
    }
    throw new WorkChatCreationError('NOT_FOUND', 'The project folder is no longer available on this instance.');
  }

  private async replay(
    sourceId: string,
    requestId: string,
    payloadHash: string,
    project: ProjectRef,
  ): Promise<string | undefined> {
    const entry = (await this.database.db
      .prepare('SELECT payload_hash, thread_id FROM voice_work_creations WHERE source_chat_id = ? AND request_id = ?')
      .get(sourceId, requestId)) as CreationRow | undefined;
    if (!entry) return undefined;
    if (entry.payload_hash !== payloadHash)
      throw new WorkChatCreationError('ID_CONFLICT', 'This request ID was already used for different chat details.');
    await this.projectIdentity(project);
    const draft = await this.threads.get(entry.thread_id);
    if (!draft || draft.cwd !== project.cwd)
      throw new WorkChatCreationError('NOT_FOUND', 'The work chat created by this request was removed or moved.');
    return draft.id;
  }
}
