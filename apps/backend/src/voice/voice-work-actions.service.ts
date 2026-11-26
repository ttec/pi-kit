import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  CreateWorkChatParamsSchema,
  SendChatMessageCallSchema,
  redact,
  type DeliveryResult,
  type ThreadRef,
  type VoiceChatRef,
  type VoiceContextFreeError,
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
import type { VoiceWorkLease } from './voice-live.service';
import { VoiceWorkDelivery } from './voice-work-delivery';
import { type VoiceRoutineOp, type VoiceWorkIntent } from './voice-work-intent';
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
  activation_done: 0 | 1;
}

export interface VoiceWorkActionResult {
  status: 'instructionRequired' | 'unavailable' | 'ambiguous' | 'unknown' | 'done' | 'placementPending';
  op?: VoiceRoutineOp;
  commandId?: string;
  target?: ThreadRef;
  title?: string;
  project?: string;
  delivery?: DeliveryResult;
  error?: VoiceContextFreeError;
  placement?: 'pending' | 'ready';
  activation?: 'done' | 'pending' | 'conflict' | 'unavailable';
}

type Target = Extract<VoiceWorkIntent, { op: 'send' }>['target'];
const folded = (name: string) => name.normalize('NFC').trim().toLowerCase();
const hash = (value: object) => createHash('sha256').update(canonicalVoiceJson(value), 'utf8').digest('hex');

class Unresolved extends Error {
  constructor(readonly status: 'unavailable' | 'ambiguous') {
    super(status);
  }
}

/** The live host supplies work intents grounded in a fresh authenticated user turn. */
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

  /** The host admitted this intent against the final user turn before supplying its receipt key. */
  async executeAuthorized(
    lease: VoiceWorkLease,
    signal: AbortSignal,
    turnId: string,
    intent: VoiceWorkIntent,
  ): Promise<VoiceWorkActionResult> {
    const source = lease.session.voiceChatRef;
    const assertCurrent = async () => {
      signal.throwIfAborted();
      await lease.assertCurrent();
    };
    let command: Command | undefined;
    let target: ThreadRef | undefined;
    let activation: VoiceWorkActionResult['activation'];
    const result = async (
      status: VoiceWorkActionResult['status'],
      delivery?: DeliveryResult,
    ): Promise<VoiceWorkActionResult> => {
      const row = target && (await this.rows.get(target.threadId));
      return {
        status,
        op: intent.op,
        ...(command ? { commandId: command.command_id, project: command.project_cwd } : {}),
        ...(target ? { target } : {}),
        ...(row?.title ? { title: redact(row.title) } : {}),
        ...(delivery ? { delivery } : {}),
        ...(activation ? { activation } : {}),
        ...(intent.op === 'create' && intent.worktree && target
          ? {
              placement: (await this.rows.draftWorktree(target.threadId))?.actual_path
                ? ('ready' as const)
                : ('pending' as const),
            }
          : {}),
      };
    };
    try {
      await assertCurrent();
      const chat = await this.chats.get(source);
      if (!chat || source.instanceId !== this.instance.instanceId) return await result('unavailable');
      const binding = await this.sessions.binding(lease.session);
      if (binding.surfaceId !== lease.surfaceId) return await result('unavailable');
      const db = this.database.db;
      const key = [lease.session.sessionId, turnId] as const;
      const read = async () =>
        (await db.prepare('SELECT * FROM voice_work_commands WHERE session_id = ? AND turn_id = ?').get(...key)) as
          Command | undefined;
      const assertWrite = async () => {
        await assertCurrent();
        const { session, pluginId, fixedConfigHash, surfaceId } = binding;
        await this.guard.assertAllowed(db, {
          request: { category: 'newWork', session, pluginId, fixedConfigHash },
          surfaceId,
        });
      };
      const transaction = async <T>(run: () => Promise<T>) =>
        await this.database.durable(
          async () =>
            await db
              .transaction(async () => {
                await assertWrite();
                return await run();
              })
              .immediate(),
        );
      const start = async (stage: 'mutation' | 'delivery') =>
        await transaction(
          async () =>
            (
              await db
                .prepare(
                  `UPDATE voice_work_commands SET ${stage}_started = 1
                 WHERE session_id = ? AND turn_id = ? AND ${stage}_started = 0`,
                )
                .run(...key)
            ).changes === 1,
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
      command = await transaction(async () => {
        const previous = await read();
        if (previous) {
          if (previous.intent_hash !== intentHash) throw new Unresolved('unavailable');
          return previous;
        }
        const selected =
          intent.op === 'create' ? undefined : await this.resolve(intent.target, source, intent.op === 'restore');
        const cwd = intent.op === 'create' ? await this.project(intent.project, chat.projectRef.cwd) : selected!.cwd;
        await db
          .prepare(
            `INSERT INTO voice_work_commands
           (session_id, turn_id, intent_hash, command_id, creation_id, delivery_id, project_cwd, thread_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(...key, intentHash, randomUUID(), randomUUID(), randomUUID(), cwd, selected?.id ?? null);
        return (await read())!;
      });
      if (!(await this.projects.listWorkspaces()).some(({ cwd }) => cwd === command?.project_cwd))
        return await result('unavailable');

      const publishMutation = async (id: string) => {
        await assertWrite();
        await db
          .prepare(
            'UPDATE voice_work_commands SET thread_id = ?, mutation_done = 1 WHERE session_id = ? AND turn_id = ?',
          )
          .run(id, ...key);
      };
      const ref = (threadId: string): ThreadRef => ({ instanceId: source.instanceId, threadId });
      if (command.thread_id) target = ref(command.thread_id);
      if (intent.op === 'focus') {
        if (!target) return await result('unavailable');
        if (command.mutation_done) return await result('done');
        const focused = target;
        const project = command.project_cwd;
        const assertSelection = async () => {
          await assertCurrent();
          await this.assertTarget(focused, project);
        };
        await assertSelection();
        if (!(await start('mutation'))) return await result((await read())?.mutation_done ? 'done' : 'unknown');
        try {
          await this.select(
            binding,
            lease,
            focused,
            assertSelection,
            async () => await publishMutation(focused.threadId),
          );
        } catch (error) {
          if (!(await read())?.mutation_done) throw error;
        }
        return await result((await read())?.mutation_done ? 'done' : 'unavailable');
      }
      if (intent.op !== 'send' && !command.mutation_done) {
        const authority = { source, assertCurrent };
        let id: string | undefined;
        if (intent.op === 'create') {
          const create = request(command);
          if (await start('mutation')) {
            try {
              const created = await this.creation.create(create, authority, {
                id: command.creation_id,
                onInsert: async (threadId) => {
                  await assertWrite();
                  if (intent.worktree) await this.rows.saveDraftWorktree(threadId, {});
                },
              });
              id = created.threadRef.threadId;
            } catch {
              id = await this.creation.receipt(create, authority);
            }
          } else {
            id = await this.creation.receipt(create, authority);
          }
        } else if (target && (await start('mutation'))) {
          const row = await this.assertTarget(target, command.project_cwd, intent.op === 'restore');
          const assertMutation = async () => {
            await assertCurrent();
            const current = await this.assertTarget(target!, row.cwd, intent.op === 'restore');
            if (
              current.createdAt !== row.createdAt ||
              current.sessionPath !== row.sessionPath ||
              current.sessionCwd !== row.sessionCwd
            )
              throw new Unresolved('unavailable');
          };
          const copyReceipt = { assertCurrent: assertMutation, published: publishMutation };
          if (intent.op === 'restore') {
            id = (await this.threads.patch(target.threadId, { archived: false }, assertMutation)).id;
          } else if (intent.op === 'rename') {
            if (!intent.title || Array.from(intent.title).length > 200) return await result('unavailable');
            id = (await this.threads.patch(target.threadId, { title: redact(intent.title) }, assertMutation)).id;
          } else {
            try {
              const copy =
                intent.op === 'fork'
                  ? await this.threads.fork(target.threadId, { ...copyReceipt, reservedId: command.creation_id })
                  : await this.threads.clone(target.threadId, undefined, copyReceipt);
              id = copy.id;
            } catch {
              const receipt = await read();
              if (receipt?.mutation_done) id = receipt.thread_id ?? undefined;
            }
          }
        } else if (
          intent.op === 'rename' &&
          target &&
          (await this.rows.get(target.threadId))?.title === redact(intent.title)
        ) {
          id = target.threadId;
        } else if (intent.op === 'restore' && target && (await this.rows.get(target.threadId))?.archived === false) {
          id = target.threadId;
        }
        if (!id) return await result('unknown');
        target = ref(id);
        if (!(await read())?.mutation_done) await transaction(async () => await publishMutation(id));
      }
      if (!target) return await result('unknown');
      await this.assertTarget(target, command.project_cwd);
      if (intent.op === 'create' && intent.activation === 'ask') activation = 'pending';
      if (intent.op === 'create' && intent.activation === 'activate') {
        activation = await this.activateCreated(lease, target, intent.targetRevision, assertCurrent, {
          project: command.project_cwd,
          commandId: command.command_id,
        });
      }
      if (sendText && (intent.op === 'send' || intent.op === 'create')) {
        const call = SendChatMessageCallSchema.parse({
          v: 2,
          callId: command.command_id,
          op: 'sendChatMessage',
          params: { requestId: command.delivery_id, target, text: sendText, delivery: 'followUp' },
        });
        const dispatchTarget = target;
        const project = command.project_cwd;
        const deliveryLease = lease;
        if (!command.delivery_started) {
          const error = this.delivery.availabilityError();
          if (error) return { ...(await result('unavailable')), error };
          if (await this.rows.draftWorktree(target.threadId))
            await this.threads.ensureDraftWorktree(
              target.threadId,
              assertCurrent,
              intent.op === 'create' && intent.worktree,
            );
          await this.assertTarget(dispatchTarget, project);
          await deliveryLease.assertCurrent();
          if (await start('delivery')) {
            const sent = await this.delivery.send(deliveryLease, signal, call).catch(() => undefined);
            if (sent?.ok && sent.result.status !== 'unknown') {
              return await result(sent.result.status === 'failed' ? 'unavailable' : 'done', sent.result);
            }
          }
        }
        const receipt = await this.delivery.status(deliveryLease, signal, {
          v: 2,
          callId: command.command_id,
          op: 'getDeliveryStatus',
          params: { requestId: command.delivery_id, threadRef: target },
        });
        if (!receipt.ok || !receipt.result.found) return await result('unknown');
        const delivery = receipt.result.delivery;
        if (delivery.status === 'unknown') return await result('unknown', delivery);
        return await result(delivery.status === 'failed' ? 'unavailable' : 'done', delivery);
      }
      return await result(
        intent.op === 'create' && intent.worktree && !(await this.rows.draftWorktree(target.threadId))?.actual_path
          ? 'placementPending'
          : 'done',
      );
    } catch (error) {
      return await result(error instanceof Unresolved ? error.status : command ? 'unknown' : 'unavailable');
    }
  }

  async activateCreated(
    lease: VoiceWorkLease,
    target: ThreadRef,
    expectedRevision: string | undefined,
    assertCurrent: () => void | Promise<void>,
    creation: { project: string; commandId: string },
  ): Promise<'done' | 'conflict' | 'unavailable'> {
    const source = lease.session.voiceChatRef;
    const key = [lease.session.sessionId, creation.commandId, creation.project, target.threadId] as const;
    const db = this.database.db;
    const where = 'WHERE session_id = ? AND command_id = ? AND project_cwd = ? AND thread_id = ? AND mutation_done = 1';
    const receipt = async () =>
      (await db.prepare(`SELECT activation_done FROM voice_work_commands ${where}`).get(...key)) as
        { activation_done: number } | undefined;
    let selectionRecorded = false;
    const assertSelection = async () => {
      await assertCurrent();
      await this.assertTarget(target, creation.project);
      if (!selectionRecorded && (await this.routing.currentTargetRevision(source)) !== expectedRevision)
        throw new Unresolved('unavailable');
    };
    try {
      await assertCurrent();
      if (target.instanceId !== source.instanceId) return 'unavailable';
      const existing = await receipt();
      if (!existing) return 'unavailable';
      if (existing.activation_done) return 'done';
      await assertSelection();
      const afterSelection = async () => {
        if (!(await db.prepare(`UPDATE voice_work_commands SET activation_done = 1 ${where}`).run(...key)).changes)
          throw new Unresolved('unavailable');
        selectionRecorded = true;
      };
      await this.select(await this.sessions.binding(lease.session), lease, target, assertSelection, afterSelection);
    } catch {
      // The creation receipt remains valid if selecting the new thread fails.
    }
    if ((await receipt())?.activation_done) return 'done';
    return (await this.routing.currentTargetRevision(source)) === expectedRevision ? 'unavailable' : 'conflict';
  }

  async pinWorkTarget(
    lease: VoiceWorkLease,
    target: Target,
    includeArchived = false,
  ): Promise<ThreadRef | 'ambiguous' | 'unavailable'> {
    try {
      await lease.assertCurrent();
      const source = lease.session.voiceChatRef;
      const row = await this.resolve(target, source, includeArchived);
      const ref = { instanceId: source.instanceId, threadId: row.id };
      await this.assertTarget(ref, row.cwd, includeArchived);
      return ref;
    } catch (error) {
      return error instanceof Unresolved ? error.status : 'unavailable';
    }
  }

  private async project(name: string | undefined, fallback: string): Promise<string> {
    const candidates = (await this.projects.listWorkspaces()).filter((project) =>
      name ? folded(project.name) === folded(name) || project.cwd === name : project.cwd === fallback,
    );
    return this.unique(candidates).cwd;
  }

  private async resolve(target: Target, source: VoiceChatRef, includeArchived = false) {
    const project = target.project ? await this.project(target.project, '') : undefined;
    if (target.kind === 'pinned') {
      const row = await this.rows.get(target.ref.threadId);
      if (!row || target.ref.instanceId !== source.instanceId || (project && row.cwd !== project))
        throw new Unresolved('unavailable');
      return await this.assertTarget(target.ref, row.cwd, includeArchived);
    }
    if (target.kind === 'current') {
      const current = (await this.assignments.current(source))?.chat.chatRef;
      if (!current || current.instanceId !== source.instanceId) throw new Unresolved('unavailable');
      const row = await this.rows.get(current.threadId);
      if (!row || (project && row.cwd !== project)) throw new Unresolved('unavailable');
      return await this.assertTarget(current, row.cwd, includeArchived);
    }
    const projects = new Set((await this.projects.listWorkspaces()).map(({ cwd }) => cwd));
    const matches = (row: { title: string | null; cwd: string }) =>
      !!row.title &&
      folded(row.title) === folded(target.name) &&
      projects.has(row.cwd) &&
      (!project || row.cwd === project);
    return this.unique((await this.rows.list({ includeArchived })).filter(matches));
  }

  private unique<T>(candidates: T[]): T {
    if (candidates.length !== 1) throw new Unresolved(candidates.length ? 'ambiguous' : 'unavailable');
    return candidates[0];
  }

  private async assertTarget(target: ThreadRef, project: string, includeArchived = false) {
    const row = await this.rows.get(target.threadId);
    if (
      row?.cwd !== project ||
      (!includeArchived && row.archived) ||
      !(await this.projects.listWorkspaces()).some(({ cwd }) => cwd === project)
    )
      throw new Unresolved('unavailable');
    return row;
  }

  private async select(
    binding: Awaited<ReturnType<VoiceSessionRepository['binding']>>,
    lease: VoiceWorkLease,
    threadRef: ThreadRef,
    assertCurrent: () => void | Promise<void>,
    selectionRecorded?: () => void | Promise<void>,
  ): Promise<boolean> {
    const reply = await this.routing.execute(
      { v: 1, callId: randomUUID(), op: 'setCurrentChat', params: { threadRef } },
      {
        source: lease.session.voiceChatRef,
        live: binding,
        principalId: lease.principalId,
        connectionId: lease.surfaceId,
        assertCurrent,
        selectionRecorded,
        selectionOrigin: 'model',
      },
    );
    return reply.ok;
  }
}
