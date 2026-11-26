import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, readlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { redact, type RemoveFolder } from '@pi-kit/protocol';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { type ThreadRow, ThreadsRepository } from '../db/threads.repository';
import { sameVoiceSession } from '../db/voice-conversation-records';
import { VoiceSessionRepository } from '../db/voice-session.repository';
import { VoiceSessionWriteGuard } from '../db/voice-session-write-guard';
import { VoiceWorkAssignmentsRepository } from '../db/voice-work-assignments.repository';
import { sessionMtime } from '../threads/session-files';
import { ThreadsService } from '../threads/threads.service';
import * as git from '../worktree/worktree-git';
import { resolveBase } from '../worktree/worktree-paths';
import { WorktreeService } from '../worktree/worktree.service';
import type { VoiceRuntimeLease, VoiceWorkLease } from './voice-live.service';
import type { AuthorizedConfirmedVoiceIntent } from './voice-confirmed-intent';

const lifetimeMs = 60_000;
const maxTurnsPerSession = 4096;

export interface VoiceConfirmedActionResult {
  status:
    | 'confirmationRequired'
    | 'done'
    | 'unavailable'
    | 'ambiguous'
    | 'stale'
    | 'unknown'
    | 'useApp'
    | 'conflict'
    | 'cancelled';
  message: string;
  pending?: VoicePendingConfirmedAction;
}

export interface VoicePendingConfirmedAction {
  readonly id: string;
  readonly originalTurn: Readonly<{ id: string; text: string }>;
  readonly summary: string;
  readonly intent: AuthorizedConfirmedVoiceIntent;
  readonly scope: Readonly<{
    thread: string;
    project: string;
    computer: string;
    branch?: string;
    disposition?: 'keep' | 'remove';
    strategy?: 'merge' | 'rebase';
    worktreeRemoval?: RemoveFolder;
  }>;
}

type Action = AuthorizedConfirmedVoiceIntent;
type Turn = { id: string; text: string };
type Input = { intent?: Action; pendingId?: string; cancel?: boolean; requireRestatement?: boolean };

type FailureStatus = 'unavailable' | 'ambiguous' | 'stale' | 'useApp' | 'conflict';
class Rejected extends Error {
  constructor(
    readonly status: FailureStatus,
    message: string,
  ) {
    super(message);
  }
}

interface Target {
  row: ThreadRow;
  revision: string;
  project: string;
  computer: string;
  selected: string | undefined;
}
interface Snapshot {
  key: string;
  description: string;
  handoffRemoval?: RemoveFolder;
  branch?: string;
}
interface Challenge {
  id: string;
  intent: Action;
  target: Target;
  snapshot: Snapshot;
  instructionId: string;
  expires: number;
  originalText: string;
}
interface Slot {
  lease: VoiceWorkLease;
  seen: Set<string>;
  pending?: Challenge;
  busy: boolean;
}

const fold = (value: string) => value.normalize('NFC').trim().toLowerCase();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const stale = () => new Rejected('stale', 'The confirmation is no longer current. Repeat the original instruction.');
const unavailable = () => new Rejected('unavailable', 'That thread or action is unavailable on this computer.');

function rowKey(row: ThreadRow): string {
  return JSON.stringify([
    row.id,
    row.createdAt,
    row.cwd,
    row.title,
    row.sessionPath,
    row.sessionCwd,
    row.archived,
    row.updatedAt,
    row.worktreePath,
    row.branch,
    row.baseBranch,
    row.messageCount,
    row.logMtime,
    sessionMtime(row.sessionPath),
  ]);
}

function label(value: string): string {
  return (
    redact(value)
      // eslint-disable-next-line no-control-regex -- Confirmation labels deliberately remove control characters.
      .replace(/[\u0000-\u001f\u007f]/gu, ' ')
      .slice(0, 240)
  );
}

function exactLabel(value: string): string {
  const safe = label(value);
  if (safe !== value)
    throw new Rejected('useApp', 'Use Pi-Kit to review this action. The exact target cannot be described safely.');
  return safe;
}

/** Receives finalized user turns directly from the host. No tool, history or work event enters this path. */
@Injectable()
export class VoiceConfirmedActions {
  private readonly slots = new Map<string, Slot>();

  constructor(
    private readonly database: DatabaseService,
    private readonly sessions: VoiceSessionRepository,
    private readonly guard: VoiceSessionWriteGuard,
    private readonly instance: InstanceRepository,
    private readonly projects: MetaRepository,
    private readonly rows: ThreadsRepository,
    private readonly threads: ThreadsService,
    private readonly assignments: VoiceWorkAssignmentsRepository,
    private readonly worktrees: WorktreeService,
  ) {}

  proposeAuthorized(
    lease: VoiceWorkLease,
    signal: AbortSignal,
    turn: Turn,
    intent: AuthorizedConfirmedVoiceIntent,
    requireRestatement = true,
  ): Promise<VoiceConfirmedActionResult> {
    return this.apply(lease, signal, turn, { intent: structuredClone(intent), requireRestatement });
  }

  pending(lease: VoiceRuntimeLease): VoicePendingConfirmedAction | undefined {
    lease.assertCurrent();
    const pending = this.slot(lease).pending;
    if (!pending || pending.expires <= Date.now()) return;
    return this.pendingView(pending);
  }

  /** The host has verified the fresh final user turn against this exact pending scope. */
  confirmAuthorized(
    lease: VoiceWorkLease,
    signal: AbortSignal,
    turn: Turn,
    pendingId: string,
  ): Promise<VoiceConfirmedActionResult> {
    return this.apply(lease, signal, turn, { pendingId });
  }

  cancelAuthorized(
    lease: VoiceWorkLease,
    signal: AbortSignal,
    turnId: string,
    pendingId: string,
  ): Promise<VoiceConfirmedActionResult> {
    return this.apply(lease, signal, { id: turnId, text: '' }, { pendingId, cancel: true });
  }

  private async apply(
    lease: VoiceWorkLease,
    signal: AbortSignal,
    turn: Turn,
    input: Input,
  ): Promise<VoiceConfirmedActionResult> {
    const { intent, pendingId, cancel } = input;
    const confirming = !!pendingId;
    if (
      !turn.id ||
      turn.id.length > 256 ||
      Buffer.byteLength(turn.text) > 64 * 1024 ||
      (cancel && !pendingId) ||
      (!cancel && !turn.text.trim())
    )
      return { status: 'stale', message: stale().message };
    const sessionId = lease.session.sessionId;
    let commandId: string | undefined;
    let slot: Slot | undefined;
    let claimed = false;
    try {
      const binding = await this.sessions.binding(lease.session);
      if (binding.surfaceId !== lease.surfaceId || lease.session.voiceChatRef.instanceId !== this.instance.instanceId)
        throw unavailable();
      const db = this.database.db;
      const assertCurrent = async () => {
        signal.throwIfAborted();
        await lease.assertCurrent();
        const { session, pluginId, fixedConfigHash, surfaceId } = binding;
        await db.transaction(
          async () =>
            await this.guard.assertAllowed(db, {
              request: { category: 'newWork', session, pluginId, fixedConfigHash },
              surfaceId,
            }),
        )();
      };
      await assertCurrent();
      slot = this.slot(lease);
      if (slot.seen.has(turn.id) || slot.seen.size >= maxTurnsPerSession) throw stale();
      slot.seen.add(turn.id);
      if (slot.busy) throw stale();
      slot.busy = claimed = true;
      const pending = slot.pending;
      slot.pending = undefined;
      if (
        confirming &&
        (!pending || pending.id !== pendingId || pending.instructionId === turn.id || pending.expires <= Date.now())
      )
        throw stale();
      if (cancel) return { status: 'cancelled', message: 'The pending action was cancelled.' };
      const action = pending && confirming ? pending.intent : intent;
      if (!action) throw stale();
      const target = await this.resolve(lease, action);
      if (pending && confirming && !this.sameTarget(target, pending.target)) throw stale();
      const assertTarget = async () => {
        await assertCurrent();
        const current = await this.resolve(lease, action);
        if (!this.sameTarget(current, target)) throw stale();
      };
      const snapshot = await this.snapshot(action, target.row);
      await assertTarget();
      if (!confirming) {
        const summary = `${snapshot.description} for ${this.where(target, exactLabel)}`;
        const message = input.requireRestatement
          ? `Confirm ${summary}. In a separate response, restate the action and target, including its branch and worktree disposition where applicable.`
          : `Confirm ${summary}. Ask the user to approve this exact action in a separate response.`;
        if (message.length > 1500)
          throw new Rejected(
            'useApp',
            'Use Pi-Kit to review this action. The confirmation summary is too long for voice.',
          );
        slot.pending = {
          id: randomUUID(),
          intent: action,
          target,
          snapshot,
          instructionId: turn.id,
          expires: Date.now() + lifetimeMs,
          originalText: turn.text,
        };
        return {
          status: 'confirmationRequired',
          message,
          pending: this.pendingView(slot.pending),
        };
      }
      if (!pending || snapshot.key !== pending.snapshot.key) throw stale();

      const beforeMutation = async () => {
        if ((await this.snapshot(action, target.row)).key !== snapshot.key) throw stale();
        await assertTarget();
        if (pending.expires <= Date.now()) throw stale();
        if (commandId) return; // Fetch and the subsequent Git mutation share the same durable attempt.
        const id = randomUUID();
        const inserted = await this.database.durable(
          async () =>
            await db
              .transaction(async () => {
                await assertCurrent();
                return (
                  await db
                    .prepare(
                      `INSERT OR IGNORE INTO voice_confirmed_actions
             (session_id, instruction_turn_id, confirmation_turn_id, command_id, thread_id, operation)
             VALUES (?, ?, ?, ?, ?, ?)`,
                    )
                    .run(sessionId, pending.instructionId, turn.id, id, target.row.id, action.op)
                ).changes;
              })
              .immediate(),
        );
        if (inserted !== 1) throw stale();
        commandId = id;
      };
      const outcome = await this.mutate(action, target, beforeMutation, snapshot);
      if (commandId)
        await this.database.durable(
          async () =>
            await db
              .prepare('UPDATE voice_confirmed_actions SET outcome = ? WHERE command_id = ?')
              .run(outcome.status, commandId),
        );
      return outcome;
    } catch (error) {
      if (commandId)
        return {
          status: 'unknown',
          message: 'The action started, but its outcome is uncertain. Check the thread in Pi-Kit.',
        };
      if (error instanceof Rejected) return { status: error.status, message: error.message };
      if (error instanceof ConflictException || error instanceof BadRequestException)
        return {
          status: 'conflict',
          message: 'The thread or worktree is ineligible for that action. Check its state in Pi-Kit.',
        };
      return { status: 'unavailable', message: unavailable().message };
    } finally {
      if (slot && claimed) slot.busy = false;
    }
  }

  private pendingView(challenge: Challenge): VoicePendingConfirmedAction {
    const { intent, target, snapshot } = challenge;
    return Object.freeze({
      id: challenge.id,
      originalTurn: Object.freeze({ id: challenge.instructionId, text: challenge.originalText }),
      summary: `${snapshot.description} for ${this.where(target, exactLabel)}`,
      intent: Object.freeze({ ...intent, threadRef: Object.freeze({ ...intent.threadRef }) }),
      scope: Object.freeze({
        thread: exactLabel(target.row.title || `Untitled ${target.row.id.slice(0, 8)}`),
        project: exactLabel(target.project),
        computer: exactLabel(target.computer),
        ...('branch' in intent
          ? { branch: exactLabel(intent.branch) }
          : snapshot.branch
            ? { branch: exactLabel(snapshot.branch) }
            : {}),
        ...('disposition' in intent
          ? { disposition: intent.disposition }
          : intent.op === 'merge'
            ? { disposition: 'keep' as const }
            : {}),
        ...('strategy' in intent ? { strategy: intent.strategy } : {}),
        ...(snapshot.handoffRemoval ? { worktreeRemoval: snapshot.handoffRemoval } : {}),
      }),
    });
  }

  private slot(lease: VoiceWorkLease): Slot {
    const id = lease.session.sessionId;
    const existing = this.slots.get(id);
    if (existing) {
      if (
        !sameVoiceSession(existing.lease.session, lease.session) ||
        existing.lease.surfaceId !== lease.surfaceId ||
        existing.lease.principalId !== lease.principalId
      )
        throw stale();
      return existing;
    }
    const slot = { lease, seen: new Set<string>(), busy: false };
    this.slots.set(id, slot);
    lease.onRevoke(() => this.slots.delete(id));
    return slot;
  }

  private async resolve(lease: VoiceWorkLease, intent: Action): Promise<Target> {
    const source = lease.session.voiceChatRef;
    const current = (await this.assignments.current(source))?.chat.chatRef;
    const selected = current && JSON.stringify(current);
    const projects = new Map((await this.projects.listWorkspaces()).map((project) => [project.cwd, project.name]));
    if (intent.threadRef.instanceId !== this.instance.instanceId) throw unavailable();
    const row = await this.rows.get(intent.threadRef.threadId);
    if (!row || !projects.has(row.cwd) || (intent.op !== 'delete' && row.archived)) throw unavailable();
    const { id, cwd } = row;
    const title = row.title;
    if (
      title &&
      (await this.rows.list({ cwd: row.cwd, includeArchived: true })).some(
        (other) => other.id !== id && other.cwd === cwd && other.title && fold(other.title) === fold(title),
      )
    )
      throw new Rejected(
        'ambiguous',
        'Another thread in this project has the same title. Give the target a unique title before confirming.',
      );
    const project = projects.get(row.cwd)!;
    const sameName = [...projects.values()].filter((name) => fold(name) === fold(project)).length > 1;
    return {
      row: { ...row },
      revision: rowKey(row),
      project: sameName ? `${project} at ${row.cwd}` : project,
      computer: (await this.instance.identity()).name,
      selected,
    };
  }

  private where(target: Target, format = label): string {
    return `thread “${format(target.row.title || `Untitled ${target.row.id.slice(0, 8)}`)}” in project “${format(target.project)}” on computer “${format(target.computer)}”`;
  }

  private sameTarget(a: Target, b: Target): boolean {
    return (
      a.revision === b.revision && a.project === b.project && a.computer === b.computer && a.selected === b.selected
    );
  }

  private async snapshot(action: Action, row: ThreadRow): Promise<Snapshot> {
    const path = row.worktreePath;
    if (action.op === 'archive' || action.op === 'delete') {
      const disposition = path
        ? ` and ${action.disposition === 'keep' ? 'keeping' : 'removing'} the worktree “${exactLabel(path)}”`
        : '';
      const description = (action.op === 'archive' ? 'archiving' : 'deleting') + disposition;
      if (!path || action.disposition === 'keep')
        return { key: JSON.stringify([path, !!path && existsSync(path)]), description };
      const state = await this.worktrees.state(row);
      if (state.dirty || state.sharedWith || state.operation)
        throw new Rejected('useApp', 'Use the existing Pi-Kit dialog to review removing this worktree.');
      const refs = state.exists ? await this.gitState(path) : undefined;
      return { key: JSON.stringify([state, refs]), description };
    }
    if (action.op === 'move') {
      if (path) throw unavailable();
      const project = await this.worktrees.projectGit(row.cwd);
      const settings = await this.worktrees.settingsOf(row.cwd);
      const base = resolveBase({ setting: settings.base, current: project.branch });
      if (
        !project.git ||
        !base ||
        !(await git.validBranchName(row.cwd, action.branch)) ||
        (await git.branchExists(row.cwd, action.branch))
      )
        throw unavailable();
      const refs = await this.gitState(row.cwd, base);
      const root = await this.worktrees.rootOf(row.cwd);
      return {
        key: JSON.stringify([refs, root, base, settings.carryChanges]),
        description: `moving into a new worktree under “${exactLabel(root)}” on branch “${exactLabel(action.branch)}” from “${exactLabel(base)}”, keeping local changes in the project folder,`,
      };
    }
    if (!path || !existsSync(path)) throw unavailable();
    const refs = await this.gitState(path, row.baseBranch ?? undefined);
    const branch = exactLabel(refs.branch ?? `detached at ${refs.head.slice(0, 8)}`);
    const source = `worktree “${exactLabel(path)}” on ${branch}`;
    const state = await this.worktrees.state(row);
    if (action.op === 'merge' && (refs.operation || state.operation))
      throw new Rejected('useApp', 'Finish the merge or rebase in Pi-Kit before merging the worktree back.');
    if (action.op === 'branch') {
      if (
        refs.branch ||
        state.operation ||
        !(await git.validBranchName(path, action.branch)) ||
        (await git.branchExists(path, action.branch))
      )
        throw unavailable();
      return {
        key: JSON.stringify([refs, state]),
        description: `creating branch “${exactLabel(action.branch)}” in ${source}`,
        branch: refs.branch ?? undefined,
      };
    }
    if (action.op === 'handoff') {
      const project = await this.gitState(row.cwd);
      const removal =
        state.removeFolder === 'now'
          ? 'removing the worktree afterwards'
          : state.removeFolder === 'after-7-days'
            ? 'scheduling the worktree for removal after seven days'
            : 'keeping the worktree';
      return {
        key: JSON.stringify([refs, state, project]),
        description: `handing off ${source} and its changes to project folder “${exactLabel(row.cwd)}”, ${removal},`,
        handoffRemoval: state.removeFolder,
        branch: refs.branch ?? undefined,
      };
    }
    if (!row.baseBranch || !refs.base) throw unavailable();
    const base = exactLabel(row.baseBranch);
    if (action.op === 'sync') {
      return {
        key: JSON.stringify([refs, state]),
        description: `syncing ${source} with “${base}” by ${action.strategy}`,
        branch: refs.branch ?? undefined,
      };
    }
    const project = await this.gitState(row.cwd);
    return {
      key: JSON.stringify([refs, state, project]),
      description: `merging ${source} into “${base}” in the project folder, committing any uncommitted worktree changes and keeping the worktree,`,
      branch: refs.branch ?? undefined,
    };
  }

  private async gitState(path: string, base?: string) {
    const root = await git.toplevel(path);
    if (!root) throw unavailable();
    const [head, branch, staged, working, untracked, baseCommit, operation] = await Promise.all([
      git.out(path, ['rev-parse', 'HEAD']),
      git.branchOf(path),
      git.out(path, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--']),
      git.out(path, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--']),
      git.out(root, ['ls-files', '--others', '--exclude-standard', '-z']),
      base ? git.run(path, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]) : undefined,
      git.operationInProgress(path),
    ]);
    const changes = createHash('sha256').update(digest(staged)).update(digest(working));
    const files = untracked.split('\0').filter(Boolean);
    if (files.length > 512)
      throw new Rejected(
        'useApp',
        'Use Pi-Kit to review this worktree. It has too many untracked files for voice confirmation.',
      );
    let bytes = 0;
    for (const file of files) {
      const entry = resolve(root, file);
      const state = await lstat(entry);
      const content = createHash('sha256');
      if (state.isSymbolicLink()) {
        content.update(await readlink(entry));
      } else if (state.isFile()) {
        for await (const chunk of createReadStream(entry)) {
          bytes += chunk.length;
          if (bytes > 64 * 1024 * 1024)
            throw new Rejected('useApp', 'Use Pi-Kit to review the untracked files in this worktree.');
          content.update(chunk);
        }
      } else {
        throw unavailable();
      }
      changes.update(JSON.stringify([file, state.mode, content.digest('hex')]));
    }
    return {
      head: head.trim(),
      branch,
      base: baseCommit?.ok ? baseCommit.stdout.trim() : null,
      operation,
      changes: changes.digest('hex'),
    };
  }

  private async mutate(
    action: Action,
    target: Target,
    beforeMutation: () => Promise<void>,
    snapshot: Snapshot,
  ): Promise<VoiceConfirmedActionResult> {
    const { row } = target;
    const where = this.where(target);
    switch (action.op) {
      case 'archive':
        await this.threads.patch(
          row.id,
          {
            archived: true,
            worktree: action.disposition,
          },
          undefined,
          beforeMutation,
        );
        return { status: 'done', message: `Archived ${where}.` };
      case 'delete':
        await this.threads.remove(row.id, action.disposition, beforeMutation);
        return { status: 'done', message: `Deleted ${where}.` };
      case 'sync': {
        const result = await this.worktrees.sync(row, action.strategy, beforeMutation);
        return {
          status: result.status === 'conflict' ? 'conflict' : 'done',
          message: `${where}. ${label(result.message)}`,
        };
      }
      case 'merge': {
        const result = await this.worktrees.merge(row, { mode: 'merge', remove: false }, beforeMutation);
        return {
          status: result.status === 'conflict' ? 'conflict' : 'done',
          message: `${where}. ${label(result.message)}`,
        };
      }
      case 'branch':
        await this.worktrees.createBranch(row, action.branch, beforeMutation);
        return { status: 'done', message: `Created branch “${label(action.branch)}” for ${where}.` };
      case 'move':
      case 'handoff': {
        if (action.op === 'handoff' && !snapshot.handoffRemoval) throw stale();
        const result = await this.worktrees.handoff(
          row,
          action.op === 'move'
            ? { to: 'worktree', branch: action.branch, carryChanges: false, setup: null }
            : { to: 'local' },
          beforeMutation,
          snapshot.handoffRemoval,
        );
        return { status: 'done', message: `${where}. ${label(result.message)}` };
      }
    }
  }
}
