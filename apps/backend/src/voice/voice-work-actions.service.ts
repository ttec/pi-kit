import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  CreateWorkChatParamsSchema,
  SendChatMessageCallSchema,
  redact,
  type DeliveryResult,
  type ThreadRef,
  type VoiceChatRef,
} from '@pi-kit/protocol';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { canonicalVoiceJson } from '../db/voice-conversation-records';
import { VoiceSessionRepository } from '../db/voice-session.repository';
import { VoiceSessionWriteGuard } from '../db/voice-session-write-guard';
import { VoiceWorkAssignmentsRepository } from '../db/voice-work-assignments.repository';
import { ThreadsService } from '../threads/threads.service';
import { VoiceChatsService } from './voice-chats.service';
import type { VoiceRuntimeLease } from './voice-live.service';
import { VoiceWorkDelivery } from './voice-work-delivery';
import { parseVoiceWorkIntent, type VoiceRoutineOp, type VoiceWorkIntent } from './voice-work-intent';
import { WorkChatCreationService } from './work-chat-creation.service';
import { WorkRoutingService } from './work-routing.service';

interface Command {
  command_id: string;
  creation_id: string;
  delivery_id: string;
  intent_hash: string;
  project_cwd: string;
  thread_id: string | null;
  mutation_started: 0 | 1;
  mutation_done: 0 | 1;
  delivery_started: 0 | 1;
}

export interface VoiceWorkActionResult {
  status: 'instructionRequired' | 'unavailable' | 'ambiguous' | 'unknown' | 'done' | 'placementPending';
  op?: VoiceRoutineOp;
  commandId?: string;
  target?: ThreadRef;
  title?: string;
  delivery?: DeliveryResult;
}

type Target = Extract<VoiceWorkIntent, { op: 'send' }>['target'];
const folded = (name: string) => name.normalize('NFC').trim().toLowerCase();
const hash = (value: object) => createHash('sha256').update(canonicalVoiceJson(value), 'utf8').digest('hex');

class Unresolved extends Error {
  constructor(readonly status: 'unavailable' | 'ambiguous') {
    super(status);
  }
}

/** The live host is the only caller. It supplies a fresh authenticated user turn, never tool or model content. */
@Injectable()
export class VoiceWorkActions {
  constructor(
    private readonly database: DatabaseService,
    private readonly sessions: VoiceSessionRepository,
    private readonly guard: VoiceSessionWriteGuard,
    private readonly instance: InstanceRepository,
    private readonly projects: MetaRepository,
    private readonly rows: ThreadsRepository,
    private readonly threads: ThreadsService,
    private readonly chats: VoiceChatsService,
    private readonly assignments: VoiceWorkAssignmentsRepository,
    private readonly routing: WorkRoutingService,
    private readonly creation: WorkChatCreationService,
    private readonly delivery: VoiceWorkDelivery,
  ) {}

  async execute(
    lease: VoiceRuntimeLease,
    signal: AbortSignal,
    turn: { id: string; text: string },
    expectedOp?: VoiceRoutineOp,
  ): Promise<VoiceWorkActionResult> {
    if (!turn.id || turn.id.length > 256 || Buffer.byteLength(turn.text) > 64 * 1024)
      return { status: 'instructionRequired' };
    const intent = parseVoiceWorkIntent(turn.text);
    if (!intent || (expectedOp && intent.op !== expectedOp)) return { status: 'instructionRequired' };
    const source = lease.session.voiceChatRef;
    const assertCurrent = () => {
      signal.throwIfAborted();
      lease.assertCurrent();
    };
    let command: Command | undefined;
    let target: ThreadRef | undefined;
    const result = (status: VoiceWorkActionResult['status'], delivery?: DeliveryResult): VoiceWorkActionResult => {
      const row = target && this.rows.get(target.threadId);
      return {
        status,
        op: intent.op,
        ...(command ? { commandId: command.command_id } : {}),
        ...(target ? { target } : {}),
        ...(row?.title ? { title: redact(row.title) } : {}),
        ...(delivery ? { delivery } : {}),
      };
    };
    try {
      assertCurrent();
      const chat = this.chats.get(source);
      if (!chat || source.instanceId !== this.instance.instanceId) return result('unavailable');
      const binding = this.sessions.binding(lease.session);
      if (binding.surfaceId !== lease.surfaceId) return result('unavailable');
      const db = this.database.db;
      const key = [lease.session.sessionId, turn.id] as const;
      const read = () =>
        db.prepare('SELECT * FROM voice_work_commands WHERE session_id = ? AND turn_id = ?').get(...key) as
          Command | undefined;
      const assertWrite = () => {
        assertCurrent();
        const { session, pluginId, fixedConfigHash, surfaceId } = binding;
        this.guard.assertAllowed(db, {
          request: { category: 'newWork', session, pluginId, fixedConfigHash },
          surfaceId,
        });
      };
      const transaction = <T>(run: () => T) =>
        this.database.durable(() =>
          db
            .transaction(() => {
              assertWrite();
              return run();
            })
            .immediate(),
        );
      const start = (stage: 'mutation' | 'delivery') =>
        transaction(
          () =>
            db
              .prepare(
                `UPDATE voice_work_commands SET ${stage}_started = 1
                 WHERE session_id = ? AND turn_id = ? AND ${stage}_started = 0`,
              )
              .run(...key).changes === 1,
        );
      const intentHash = hash(intent);
      const request = (record: Command) => {
        if (intent.op !== 'create') throw new Error('Creation arguments are unavailable.');
        const title =
          intent.title ??
          (intent.text ? Array.from(intent.text.split(/\s+/u).slice(0, 6).join(' ')).slice(0, 80).join('') : undefined);
        return CreateWorkChatParamsSchema.parse({
          requestId: record.creation_id,
          projectRef: { instanceId: source.instanceId, cwd: record.project_cwd },
          ...(title ? { title } : {}),
        });
      };
      const sendText = intent.op === 'send' || intent.op === 'create' ? intent.text : undefined;
      command = transaction(() => {
        const previous = read();
        if (previous) {
          if (previous.intent_hash !== intentHash) throw new Unresolved('unavailable');
          return previous;
        }
        const selected = intent.op === 'create' ? undefined : this.resolve(intent.target, source);
        const cwd = intent.op === 'create' ? this.project(intent.project, chat.projectRef.cwd) : selected!.cwd;
        db.prepare(
          `INSERT INTO voice_work_commands
           (session_id, turn_id, intent_hash, command_id, creation_id, delivery_id, project_cwd, thread_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(...key, intentHash, randomUUID(), randomUUID(), randomUUID(), cwd, selected?.id ?? null);
        return read()!;
      });
      if (!this.projects.listWorkspaces().some(({ cwd }) => cwd === command?.project_cwd)) return result('unavailable');

      const publishMutation = (id: string) => {
        assertWrite();
        db.prepare(
          'UPDATE voice_work_commands SET thread_id = ?, mutation_done = 1 WHERE session_id = ? AND turn_id = ?',
        ).run(id, ...key);
      };
      const ref = (threadId: string): ThreadRef => ({ instanceId: source.instanceId, threadId });
      if (command.thread_id) target = ref(command.thread_id);
      if (intent.op === 'focus') {
        if (!target) return result('unavailable');
        this.assertTarget(target, command.project_cwd);
        if (command.mutation_done) return result('done');
        if (!start('mutation')) return result('unknown');
        if (!(await this.select(binding, lease, target, assertCurrent))) return result('unavailable');
        const focused = target.threadId;
        transaction(() => publishMutation(focused));
        return result('done');
      }
      let changeTarget = false;
      if (intent.op !== 'send' && !command.mutation_done) {
        const authority = { source, assertCurrent };
        let id: string | undefined;
        if (intent.op === 'create') {
          const create = request(command);
          if (start('mutation')) {
            try {
              const created = await this.creation.create(create, authority, {
                id: command.creation_id,
                onInsert: (threadId) => {
                  assertWrite();
                  if (intent.worktree) this.rows.saveDraftWorktree(threadId, {});
                },
              });
              id = created.threadRef.threadId;
            } catch {
              id = this.creation.receipt(create, authority);
            }
          } else {
            id = this.creation.receipt(create, authority);
          }
        } else if (target && start('mutation')) {
          const row = this.assertTarget(target, command.project_cwd);
          const assertMutation = () => {
            assertCurrent();
            const current = this.assertTarget(target!, row.cwd);
            if (
              current.createdAt !== row.createdAt ||
              current.sessionPath !== row.sessionPath ||
              current.sessionCwd !== row.sessionCwd
            )
              throw new Unresolved('unavailable');
          };
          const copyReceipt = { assertCurrent: assertMutation, published: publishMutation };
          if (intent.op === 'rename') {
            if (!intent.title || Array.from(intent.title).length > 200) return result('unavailable');
            id = (await this.threads.patch(target.threadId, { title: redact(intent.title) }, assertMutation)).id;
          } else {
            try {
              const copy =
                intent.op === 'fork'
                  ? await this.threads.fork(target.threadId, { ...copyReceipt, reservedId: command.creation_id })
                  : await this.threads.clone(target.threadId, undefined, copyReceipt);
              id = copy.id;
            } catch {
              const receipt = read();
              if (receipt?.mutation_done) id = receipt.thread_id ?? undefined;
            }
          }
        } else if (intent.op === 'rename' && target && this.rows.get(target.threadId)?.title === redact(intent.title)) {
          id = target.threadId;
        }
        if (!id) return result('unknown');
        target = ref(id);
        if (!read()?.mutation_done) transaction(() => publishMutation(id));
        changeTarget = true;
      }
      if (!target) return result('unknown');
      this.assertTarget(target, command.project_cwd);
      if (sendText && (intent.op === 'send' || intent.op === 'create')) {
        const call = SendChatMessageCallSchema.parse({
          v: 1,
          callId: command.command_id,
          op: 'sendChatMessage',
          params: { requestId: command.delivery_id, target, text: sendText, delivery: 'followUp' },
        });
        let firstAttempt = false;
        if (!command.delivery_started) {
          if (this.rows.draftWorktree(target.threadId))
            await this.threads.ensureDraftWorktree(
              target.threadId,
              assertCurrent,
              intent.op === 'create' && intent.worktree,
            );
          firstAttempt = start('delivery');
          if (firstAttempt) {
            const sent = await this.delivery.send(lease, signal, call).catch(() => undefined);
            if (sent?.ok && sent.result.retry !== 'blockedUnknown') {
              if (sent.result.status !== 'failed') await this.select(binding, lease, target, assertCurrent);
              return result(sent.result.status === 'failed' ? 'unavailable' : 'done', sent.result);
            }
          }
        }
        const receipt = await this.delivery.status(lease, signal, {
          v: 1,
          callId: command.command_id,
          op: 'getDeliveryStatus',
          params: { requestId: command.delivery_id, threadRef: target },
        });
        if (!receipt.ok || !receipt.result.found) return result('unknown');
        const delivery = receipt.result.delivery;
        if (delivery.retry === 'blockedUnknown') return result('unknown', delivery);
        if (firstAttempt && delivery.status !== 'failed') await this.select(binding, lease, target, assertCurrent);
        return result(delivery.status === 'failed' ? 'unavailable' : 'done', delivery);
      }
      if (changeTarget) await this.select(binding, lease, target, assertCurrent);
      return result(
        intent.op === 'create' && intent.worktree && !this.rows.draftWorktree(target.threadId)?.actual_path
          ? 'placementPending'
          : 'done',
      );
    } catch (error) {
      return result(error instanceof Unresolved ? error.status : command ? 'unknown' : 'unavailable');
    }
  }

  private project(name: string | undefined, fallback: string): string {
    const candidates = this.projects
      .listWorkspaces()
      .filter((project) => (name ? folded(project.name) === folded(name) : project.cwd === fallback));
    return this.unique(candidates).cwd;
  }

  private resolve(target: Target, source: VoiceChatRef) {
    if (target.kind === 'current') {
      const current = this.assignments.current(source)?.chat.chatRef;
      if (!current || current.instanceId !== source.instanceId) throw new Unresolved('unavailable');
      const row = this.rows.get(current.threadId);
      if (!row) throw new Unresolved('unavailable');
      return this.assertTarget(current, row.cwd);
    }
    const projects = new Set(this.projects.listWorkspaces().map(({ cwd }) => cwd));
    return this.unique(
      this.rows.list().filter((row) => row.title && folded(row.title) === folded(target.name) && projects.has(row.cwd)),
    );
  }

  private unique<T>(candidates: T[]): T {
    if (candidates.length !== 1) throw new Unresolved(candidates.length ? 'ambiguous' : 'unavailable');
    return candidates[0];
  }

  private assertTarget(target: ThreadRef, project: string) {
    const row = this.rows.get(target.threadId);
    if (row?.cwd !== project || row.archived || !this.projects.listWorkspaces().some(({ cwd }) => cwd === project))
      throw new Unresolved('unavailable');
    return row;
  }

  private async select(
    binding: ReturnType<VoiceSessionRepository['binding']>,
    lease: VoiceRuntimeLease,
    threadRef: ThreadRef,
    assertCurrent: () => void,
  ): Promise<boolean> {
    const reply = await this.routing.execute(
      { v: 1, callId: randomUUID(), op: 'setCurrentChat', params: { threadRef } },
      {
        source: lease.session.voiceChatRef,
        live: binding,
        principalId: lease.principalId,
        connectionId: lease.surfaceId,
        assertCurrent,
      },
    );
    return reply.ok;
  }
}
