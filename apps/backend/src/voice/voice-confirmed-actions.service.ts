import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { createHash, randomInt, randomUUID } from 'node:crypto';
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
import type { VoiceRuntimeLease } from './voice-live.service';
import { type ConfirmedVoiceIntent, parseConfirmedVoiceIntent, spokenConfirmation } from './voice-confirmed-intent';

const lifetimeMs = 60_000;
const maxTurnsPerSession = 4096;

export interface VoiceConfirmedActionResult {
  status: 'confirmationRequired' | 'done' | 'unavailable' | 'ambiguous' | 'stale' | 'unknown' | 'useApp' | 'conflict';
  message: string;
}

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
}
interface Challenge {
  intent: ConfirmedVoiceIntent;
  target: Target;
  snapshot: Snapshot;
  instructionId: string;
  code: string;
  expires: number;
  readbackSent: boolean;
}
interface Slot {
  lease: VoiceRuntimeLease;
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
  return redact(value)
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .slice(0, 240);
}

function exactLabel(value: string): string {
  const safe = label(value);
  if (safe !== value)
    throw new Rejected('useApp', 'Use Pi-Kit to review this action. The exact target cannot be read back safely.');
  return safe;
}

/** Receives finalized user turns directly from the host. No tool, history or work event enters this path. */
@Injectable()
export class VoiceConfirmedActions {
  private readonly slots = new Map<string, Slot>();

  noteReadbackSent(lease: VoiceRuntimeLease, turnId: string): void {
    lease.assertCurrent();
    const pending = this.slots.get(lease.session.sessionId)?.pending;
    if (pending?.instructionId === turnId && pending.expires > Date.now()) pending.readbackSent = true;
  }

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

  async handle(
    lease: VoiceRuntimeLease,
    signal: AbortSignal,
    turn: { id: string; text: string },
    options: { allowConfirmation?: boolean } = {},
  ): Promise<VoiceConfirmedActionResult | undefined> {
    const intent = parseConfirmedVoiceIntent(turn.text);
    const code = spokenConfirmation(turn.text);
    if (!intent && !code) return;
    if (!turn.id || turn.id.length > 256) return { status: 'stale', message: stale().message };
    const sessionId = lease.session.sessionId;
    let commandId: string | undefined;
    let slot: Slot | undefined;
    let claimed = false;
    try {
      const binding = this.sessions.binding(lease.session);
      if (binding.surfaceId !== lease.surfaceId || lease.session.voiceChatRef.instanceId !== this.instance.instanceId)
        throw unavailable();
      const db = this.database.db;
      const assertCurrent = () => {
        signal.throwIfAborted();
        lease.assertCurrent();
        const { session, pluginId, fixedConfigHash, surfaceId } = binding;
        db.transaction(() =>
          this.guard.assertAllowed(db, {
            request: { category: 'newWork', session, pluginId, fixedConfigHash },
            surfaceId,
          }),
        )();
      };
      assertCurrent();
      slot = this.slot(lease);
      if (slot.seen.has(turn.id) || slot.seen.size >= maxTurnsPerSession) throw stale();
      slot.seen.add(turn.id);
      if (slot.busy) throw stale();
      slot.busy = claimed = true;
      const pending = slot.pending;
      slot.pending = undefined;
      if (options.allowConfirmation === false && (code || intent?.op !== 'unarchive'))
        throw new Rejected(
          'useApp',
          'This voice profile cannot read back an exact confirmation. Use the existing Pi-Kit action.',
        );
      if (
        code &&
        (!pending ||
          !pending.readbackSent ||
          pending.code !== code ||
          pending.instructionId === turn.id ||
          pending.expires <= Date.now())
      )
        throw stale();
      const action = pending && code ? pending.intent : intent;
      if (!action) throw stale();
      const target = this.resolve(lease, action);
      if (pending && code && !this.sameTarget(target, pending.target)) throw stale();
      const assertTarget = () => {
        assertCurrent();
        const current = this.resolve(lease, action);
        if (!this.sameTarget(current, target)) throw stale();
      };
      const snapshot = await this.snapshot(action, target.row);
      assertTarget();
      if (!code && action.op !== 'unarchive') {
        const challenge = String(randomInt(100_000, 1_000_000));
        const message = `Confirm ${snapshot.description} for ${this.where(target, exactLabel)}. The code is ${[...challenge].join(' ')}. Say confirm followed by the code.`;
        if (message.length > 1500)
          throw new Rejected('useApp', 'Use Pi-Kit to review this action. The exact readback is too long for voice.');
        slot.pending = {
          intent: action,
          target,
          snapshot,
          instructionId: turn.id,
          code: challenge,
          expires: Date.now() + lifetimeMs,
          readbackSent: false,
        };
        return {
          status: 'confirmationRequired',
          message,
        };
      }
      if (pending && code && snapshot.key !== pending.snapshot.key) throw stale();

      const beforeMutation = async () => {
        if ((await this.snapshot(action, target.row)).key !== snapshot.key) throw stale();
        assertTarget();
        if (pending && code && pending.expires <= Date.now()) throw stale();
        if (commandId) return; // Fetch and the subsequent Git mutation share the same durable attempt.
        const id = randomUUID();
        const inserted = this.database.durable(() =>
          db
            .transaction(() => {
              assertCurrent();
              return db
                .prepare(
                  `INSERT OR IGNORE INTO voice_confirmed_actions
             (session_id, instruction_turn_id, confirmation_turn_id, command_id, thread_id, operation)
             VALUES (?, ?, ?, ?, ?, ?)`,
                )
                .run(sessionId, code ? pending!.instructionId : turn.id, turn.id, id, target.row.id, action.op).changes;
            })
            .immediate(),
        );
        if (inserted !== 1) throw stale();
        commandId = id;
      };
      const outcome = await this.mutate(action, target, beforeMutation, snapshot);
      if (commandId)
        this.database.durable(() =>
          db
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

  private slot(lease: VoiceRuntimeLease): Slot {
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

  private resolve(lease: VoiceRuntimeLease, intent: ConfirmedVoiceIntent): Target {
    const source = lease.session.voiceChatRef;
    const current = this.assignments.current(source)?.chat.chatRef;
    const selected = current && JSON.stringify(current);
    const projects = new Map(this.projects.listWorkspaces().map((project) => [project.cwd, project.name]));
    let row: ThreadRow | undefined;
    if (intent.current) {
      if (current?.instanceId !== this.instance.instanceId) throw unavailable();
      row = this.rows.get(current.threadId);
    } else {
      const matches = this.rows
        .list({ includeArchived: true })
        .filter(
          (candidate) => projects.has(candidate.cwd) && candidate.title && fold(candidate.title) === fold(intent.name),
        );
      if (matches.length > 1)
        throw new Rejected('ambiguous', 'More than one thread has that name. Use Pi-Kit to choose the exact thread.');
      [row] = matches;
    }
    if (!row || !projects.has(row.cwd) || (intent.op !== 'delete' && row.archived !== (intent.op === 'unarchive')))
      throw unavailable();
    const { id, cwd } = row;
    const title = row.title;
    if (
      intent.current &&
      title &&
      this.rows
        .list({ cwd: row.cwd, includeArchived: true })
        .some((other) => other.id !== id && other.cwd === cwd && other.title && fold(other.title) === fold(title))
    )
      throw new Rejected(
        'useApp',
        'Another thread in this project has the same title. Use Pi-Kit to choose the exact thread.',
      );
    const project = projects.get(row.cwd)!;
    const sameName = [...projects.values()].filter((name) => fold(name) === fold(project)).length > 1;
    return {
      row,
      revision: rowKey(row),
      project: sameName ? `${project} at ${row.cwd}` : project,
      computer: this.instance.identity().name,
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

  private async snapshot(action: ConfirmedVoiceIntent, row: ThreadRow): Promise<Snapshot> {
    const path = row.worktreePath;
    if (action.op === 'unarchive') return { key: '', description: 'unarchiving' };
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
      const [project, settings] = await Promise.all([
        this.worktrees.projectGit(row.cwd),
        this.worktrees.settingsOf(row.cwd),
      ]);
      const base = resolveBase({ setting: settings.base, current: project.branch });
      if (
        !project.git ||
        !base ||
        !(await git.validBranchName(row.cwd, action.branch)) ||
        (await git.branchExists(row.cwd, action.branch))
      )
        throw unavailable();
      const refs = await this.gitState(row.cwd, base);
      const root = this.worktrees.rootOf(row.cwd);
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
      };
    }
    if (!row.baseBranch || !refs.base) throw unavailable();
    const base = exactLabel(row.baseBranch);
    if (action.op === 'sync') {
      return {
        key: JSON.stringify([refs, state]),
        description: `syncing ${source} with “${base}” by ${action.strategy}`,
      };
    }
    const project = await this.gitState(row.cwd);
    return {
      key: JSON.stringify([refs, state, project]),
      description: `merging ${source} into “${base}” in the project folder, committing any uncommitted worktree changes and keeping the worktree,`,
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
    action: ConfirmedVoiceIntent,
    target: Target,
    beforeMutation: () => Promise<void>,
    snapshot: Snapshot,
  ): Promise<VoiceConfirmedActionResult> {
    const { row } = target;
    const where = this.where(target);
    switch (action.op) {
      case 'archive':
      case 'unarchive':
        await this.threads.patch(
          row.id,
          {
            archived: action.op === 'archive',
            ...('disposition' in action ? { worktree: action.disposition } : {}),
          },
          undefined,
          beforeMutation,
        );
        return { status: 'done', message: `${action.op === 'archive' ? 'Archived' : 'Unarchived'} ${where}.` };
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
