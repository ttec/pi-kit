import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { buildSessionTree } from '@pi-kit/pi-adapter';
import { NewWorktreeSchema } from '@pi-kit/protocol';
import type {
  NewLocal,
  NewWorktree,
  PatchWorkspace,
  SetThreadProtection,
  ThreadDetail,
  ThreadPlacement,
  ThreadProtection,
  ThreadSummary,
  WorktreeKeep,
  Workspace,
  VoiceWorkAssignment,
} from '@pi-kit/protocol';
import type { BackendConfig } from '../app/config';
import { CONFIG } from '../app/config.token';
import { EventLogRepository } from '../db/event-log.repository';
import { MetaRepository } from '../db/meta.repository';
import { type ThreadRow, ThreadsRepository, type WorktreeFacts } from '../db/threads.repository';
import {
  type NewPiSession,
  type PiThreadInfo,
  type PiTreeSource,
  PiSessionCorruptError,
  PiSessionService,
} from '../pi/pi-session.service';
import { WorktreeService } from '../worktree/worktree.service';
import { listWorktrees } from '../worktree/worktree-git';
import { ThreadProtectionService } from '../pi/thread-protection.service';
import { normalizePrefix } from '../worktree/worktree-paths';
import { currentBranch } from './branch';
import { OutcomesService } from './outcomes.service';
import { HistoryCorruptError, type SelectedBranch, selectBranch } from './selected-branch';
import { workFolderOf } from './work-folder';
import { sessionMtime } from './session-files';
import { contextPercent, lastAssistantLine, lastContext } from './thread-context';
import { type StateLookups, ThreadStatusService } from './thread-status.service';

export const RECONCILE_INTERVAL_MS = 30_000;

interface ThreadCopyReceipt {
  assertCurrent?(): void | Promise<void>;
  published?(id: string): void | Promise<void>;
}

/** What a run needs to know about its thread before pi is opened. */
export interface RunTarget {
  cwd: string;
  sessionPath: string;
  title: string | undefined;
  /** The leaf the app moved to, if the session file has not changed. */
  leafId: string | undefined;
  /** The thread is one of a worktree's: pi opens its session in `cwd` even when the file names another folder (the worktree is gone). */
  inWorktree: boolean;
}

/**
 * The thread list and everything that edits it. `threads` is a cache of pi's
 * session files plus our own flags; `reconcile()` keeps it honest against `SessionManager.listAll()`.
 */
@Injectable()
export class ThreadsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ThreadsService.name);
  private readonly deletedListeners = new Set<(threadId: string) => void | Promise<void>>();
  private readonly deleting = new Set<string>();
  /** Only in-flight opens: preparation is shared too, but settled session info is never cached here. */
  private readonly openingSessions = new Map<string, Promise<PiThreadInfo>>();
  private timer: NodeJS.Timeout | undefined;
  private reconciling: Promise<void> | undefined;
  private readonly draftPlacements = new Map<string, Promise<void>>();
  /** Sessions the pi command line made before the first pass finished are the user's history, not news: they start out seen. */
  private firstPassDone = false;

  constructor(
    private readonly threads: ThreadsRepository,
    private readonly events: EventLogRepository,
    private readonly meta: MetaRepository,
    private readonly sessions: PiSessionService,
    private readonly status: ThreadStatusService,
    private readonly worktrees: WorktreeService,
    private readonly outcomes: OutcomesService,
    @Inject(CONFIG) private readonly config: BackendConfig,
    private readonly protection: ThreadProtectionService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // The folder the backend was started in is always offered, even before it has a session.
    await this.meta.touchWorkspace(this.config.defaultCwd, 0);
    // Not awaited: listening must not wait for a scan of every session file.
    void this.reconcile();
    // PI_KIT_RECONCILE_MS shortens the pass for the end-to-end tests, which write session files behind the app's back.
    const interval = Number(process.env['PI_KIT_RECONCILE_MS']) || RECONCILE_INTERVAL_MS;
    this.timer = setInterval(() => void this.reconcile(), interval);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ---- reads

  async list(options: { workspace?: string; includeArchived?: boolean }): Promise<ThreadSummary[]> {
    const lookups = await this.status.lookups();
    const learning = await this.meta.learningThreads();
    return await Promise.all(
      (await this.threads.list({ cwd: options.workspace, includeArchived: options.includeArchived })).map(
        async (row) => await this.summary(row, lookups, learning),
      ),
    );
  }

  /** Projected owner status for voice discovery, without opening a thread or touching its activity. */
  async voiceWorkChats(workspace?: string, includeArchived = false) {
    const lookups = await this.status.lookups();
    return Promise.all(
      (await this.threads.list({ cwd: workspace, includeArchived })).map((row) => this.voiceWorkChatView(row, lookups)),
    );
  }

  async voiceWorkChat(threadId: string) {
    const row = await this.threads.get(threadId);
    return row && this.voiceWorkChatView(row);
  }

  private async voiceWorkChatView(row: ThreadRow, lookups?: StateLookups) {
    const state = await this.status.stateOf(row, lookups);
    const queue = this.sessions.queue(row.id);
    const lastRun = lookups ? lookups.lastRuns.get(row.id) : await this.events.lastRun(row.id);
    const status: VoiceWorkAssignment['chat']['status'] = {
      type: 'work',
      activity: state.activity,
      runActive: lastRun?.status === 'running',
      queuedCount: queue.steering.length + queue.followUp.length,
      ...(state.lastRun ? { lastRun: state.lastRun } : {}),
    };
    return { id: row.id, cwd: row.cwd, title: row.title ?? 'Untitled work thread', summary: state.summary, status };
  }

  voiceWorkModels(cwd: string) {
    this.requireDirectory(cwd);
    return this.sessions.workProjectModels();
  }

  /** The thread, and it counts as opened now. */
  async open(id: string): Promise<ThreadDetail> {
    const row = await this.require(id);
    await this.threads.touchOpened(id);
    // A commit made in the thread's folder while it is open is its outcome: the folder is watched for it.
    void this.outcomes.track(await this.workFolder(row));
    return await this.detail((await this.threads.get(id)) as ThreadRow);
  }

  /** The projects of the sidebar, in its order, each with its folder name, branch, flags and thread count. */
  async workspaces(): Promise<Workspace[]> {
    const counts = new Map<string, number>();
    for (const row of await this.threads.list()) counts.set(row.cwd, (counts.get(row.cwd) ?? 0) + 1);
    return await Promise.all(
      (await this.meta.listWorkspaces()).map(async (w) => ({
        instanceId: this.meta.instanceId,
        cwd: w.cwd,
        name: w.name,
        lastOpenedAt: w.lastOpenedAt,
        threadCount: counts.get(w.cwd) ?? 0,
        collapsed: w.collapsed,
        hidden: w.hidden,
        attendant: !w.attendantOff,
        agents: !w.agentsOff,
        branch: currentBranch(w.cwd),
        worktree: await this.worktrees.settingsOf(w.cwd),
      })),
    );
  }

  /** The user looked at the thread (opened it, or watched a run end in it). */
  async markSeen(id: string): Promise<void> {
    await this.require(id);
    await this.threads.markSeen(id);
    await this.status.touch(id);
  }

  /** A project's sidebar flags (folded, hidden, the attendant's and the background agents' opt-outs) and its worktree settings. */
  async patchWorkspace(patch: PatchWorkspace): Promise<Workspace[]> {
    const found = await this.meta.patchWorkspace(patch.cwd, {
      collapsed: patch.collapsed,
      hidden: patch.hidden,
      attendantOff: patch.attendant === undefined ? undefined : !patch.attendant,
      agentsOff: patch.agents === undefined ? undefined : !patch.agents,
    });
    if (!found) throw new NotFoundException(`Workspace ${patch.cwd} is not known.`);
    if (patch.worktree) {
      const w = patch.worktree;
      await this.meta.setWorktreeSettings(patch.cwd, {
        root: w.root,
        base: w.base,
        setup: w.setup,
        start: w.start,
        allowSwitch: w.allowBranchSwitch,
        carry: w.carryChanges,
        branchMode: w.branchMode,
        branchPrefix: w.branchPrefix === undefined ? undefined : normalizePrefix(w.branchPrefix),
        remove: w.removeFolder,
        scripts: w.setupScripts,
      });
    }
    this.status.listChanged();
    return await this.workspaces();
  }

  /**
   * Forget a project (Settings â€º Projects): it leaves the sidebar and the list of projects. Its threads, session files and folder stay where they are, and
   * so do its settings; opening the folder again (or a new thread in it) brings it back. A run in the folder has to end first.
   */
  async forgetWorkspace(cwd: string): Promise<Workspace[]> {
    if (!(await this.meta.listWorkspaces()).some((w) => w.cwd === cwd))
      throw new NotFoundException(`Workspace ${cwd} is not known.`);
    if ((await this.list({ workspace: cwd })).some((t) => t.running))
      throw new ConflictException('A run is going in this project. Stop it, then forget the project.');
    await this.meta.forgetWorkspace(cwd);
    this.status.listChanged();
    return await this.workspaces();
  }

  /** The order of the sidebar's project groups. */
  async orderWorkspaces(order: string[]): Promise<Workspace[]> {
    await this.meta.orderWorkspaces(order);
    this.status.listChanged();
    return await this.workspaces();
  }

  /** Reserve ordinary draft metadata without publishing a row or opening an AgentSession. */
  async prepareVoiceWorkDraft(
    cwd: string,
    id: string,
    title?: string,
  ): Promise<Parameters<ThreadsRepository['insertDraft']>[0]> {
    this.requireDirectory(cwd);
    const session = await this.sessions.createSession(cwd, id);
    if (session.id !== id || session.cwd !== cwd || !session.path) throw new Error('Could not prepare the work chat.');
    return { id, sessionPath: session.path, cwd, title, baseCommit: await this.outcomes.headOf(cwd) };
  }

  announceVoiceWorkDraft(cwd: string): void {
    void this.outcomes.track(cwd);
    this.status.listChanged();
  }

  // ---- writes

  /**
   * A new thread in the project's folder, or, with `local`, in the folder on another branch (switched first), or, with `worktree`, in a git worktree
   * of it.
   */
  async create(
    cwd: string,
    title?: string,
    worktree?: NewWorktree,
    local?: NewLocal,
    options: {
      setup?: 'terminal' | 'skip';
      internal?: boolean;
      onId?: (threadId: string) => void | Promise<void>;
    } = {},
  ): Promise<ThreadDetail> {
    this.requireDirectory(cwd);
    const id = randomUUID();
    // The caller learns the id before the thread exists (a verification run marks it as one before anything can look at it).
    await options.onId?.(id);
    // The branch is switched before anything else is made; a refusal (dirty folder, held branch) leaves nothing behind.
    if (local) {
      await this.worktrees.switchLocal(cwd, local);
      await this.worktrees.runLocalSetup(cwd, local.setup);
    }
    const facts: WorktreeFacts | undefined = worktree
      ? await this.worktrees.create(cwd, {
          threadId: id,
          ...(title ? { title } : {}),
          request: worktree,
          ...(options.setup ? { setup: options.setup } : {}),
        })
      : undefined;
    let session: NewPiSession;
    try {
      session = await this.sessions.createSession(facts?.path ?? cwd, id);
    } catch (error) {
      if (facts) await this.worktrees.discard(facts);
      throw error;
    }
    // Where the thread starts from: HEAD of the folder it works in; for a worktree its HEAD, which is the base branch's tip.
    const baseCommit = await this.outcomes.headOf(facts?.path ?? cwd);
    await this.threads.insertDraft({
      id: session.id,
      sessionPath: session.path,
      cwd: facts?.path ?? cwd,
      title,
      baseCommit,
      ...(facts ? { worktree: facts } : {}),
    });
    void this.outcomes.track(facts?.path ?? cwd);
    const roomPath =
      options.internal && this.config.dataDir
        ? relative(resolve(this.config.dataDir, 'rooms'), resolve(cwd)).split(sep)
        : [];
    if (roomPath.length === 2 && roomPath[0] !== '..' && roomPath[1] === 'workspace')
      await this.meta.registerInternalWorkspace(cwd);
    else await this.meta.touchWorkspace(cwd, Date.now(), { passive: options.internal === true });
    this.status.listChanged();
    return await this.detail((await this.threads.get(session.id)) as ThreadRow);
  }

  /**
   * Says where a thread that has no message yet runs (the Where row of the new-thread page): the folder on another branch, or a worktree. The empty thread
   * exists already when its page opens, so the choice is applied to it at the first Send: a worktree is made, the pi session is created again in its folder (pi keeps
   * a session under its folder), and the row moves there. A thread that has begun cannot move this way: that is a hand off.
   */
  async place(id: string, placement: ThreadPlacement): Promise<ThreadDetail> {
    const row = await this.require(id);
    const reserved = await this.threads.draftWorktree(id);
    if (reserved && !reserved.actual_path) {
      throw new ConflictException('This draft already has a worktree placement reserved for its first message.');
    }
    if (row.messageCount > 0 || existsSync(row.sessionPath) || row.worktreePath || row.origin !== 'app') {
      throw new ConflictException(
        'This thread has begun, so its folder is fixed. Hand it off from the thread menu instead.',
      );
    }
    if ((await this.events.lastRun(id))?.status === 'running')
      throw new ConflictException('A run has started in this thread.');
    const cwd = row.cwd;
    if (placement.local) {
      await this.worktrees.switchLocal(cwd, placement.local);
      await this.worktrees.runLocalSetup(cwd, placement.local.setup);
    }
    if (placement.worktree) {
      const facts = await this.worktrees.create(cwd, {
        threadId: id,
        ...(row.title ? { title: row.title } : {}),
        request: placement.worktree,
      });
      let session: NewPiSession;
      try {
        this.sessions.dispose(id);
        session = await this.sessions.createSession(facts.path, id);
      } catch (error) {
        await this.worktrees.discard(facts);
        throw error;
      }
      await this.threads.relocateDraft(id, { sessionPath: session.path, worktree: facts });
      await this.threads.setBase(id, await this.outcomes.headOf(facts.path), 'start');
      void this.outcomes.track(facts.path);
    } else if (placement.local) {
      // The checkout moved: the base the outcome is measured from is the branch's tip now.
      await this.threads.setBase(id, await this.outcomes.headOf(cwd), 'start');
    }
    this.status.listChanged();
    await this.status.touch(id);
    return await this.detail((await this.threads.get(id)) as ThreadRow);
  }

  /** A saved placement is shared by voice and workbench first-send paths. */
  async ensureDraftWorktree(
    id: string,
    assertCurrent: () => void | Promise<void> = () => undefined,
    requireOriginal = false,
  ): Promise<void> {
    await assertCurrent();
    const running = this.draftPlacements.get(id);
    const operation = running ?? this.provisionDraftWorktree(id, assertCurrent);
    if (!running) this.draftPlacements.set(id, operation);
    try {
      await operation;
      await assertCurrent();
      if (requireOriginal) {
        const original = (await this.threads.draftWorktree(id))?.actual_path;
        if (!original || (await this.require(id)).worktreePath !== original || !existsSync(original))
          throw new ConflictException('The original worktree placement is unverified.');
      }
    } finally {
      if (!running) this.draftPlacements.delete(id);
    }
  }

  private async provisionDraftWorktree(id: string, assertCurrent: () => void | Promise<void>): Promise<void> {
    const placement = await this.threads.draftWorktree(id);
    if (!placement) return;
    const row = await this.require(id);
    const unknown = () => new ConflictException('The original worktree placement is unverified.');
    if (placement.actual_path) {
      // Later sends use the thread's current placement after a workbench handoff.
      if (row.worktreePath === placement.actual_path && !existsSync(placement.actual_path)) throw unknown();
      return;
    }
    if (row.messageCount > 0 || existsSync(row.sessionPath) || row.worktreePath || row.origin !== 'app')
      throw unknown();
    const assertDraft = async () => {
      await assertCurrent();
      const current = await this.threads.get(id);
      await assertCurrent();
      if (current?.createdAt !== row.createdAt || current.cwd !== row.cwd || current.worktreePath || current.archived)
        throw unknown();
    };
    await assertDraft();
    let facts: WorktreeFacts;
    if (await this.threads.startDraftWorktree(id)) {
      facts = await this.worktrees.create(row.cwd, {
        threadId: id,
        ...(row.title ? { title: row.title } : {}),
        request: NewWorktreeSchema.parse(JSON.parse(placement.requested_json)),
        reservation: {
          plan: async (path) => {
            await assertDraft();
            await this.threads.planDraftWorktree(id, path);
          },
          ready: (ready) => this.threads.recordDraftWorktreeReady(id, ready),
        },
      });
    } else {
      if (!placement.ready_json) throw unknown();
      facts = JSON.parse(placement.ready_json) as WorktreeFacts;
      const listed = (await listWorktrees(row.cwd)).find(({ path }) => resolve(path) === resolve(facts.path));
      if (
        facts.path !== placement.planned_path ||
        facts.projectCwd !== row.cwd ||
        !existsSync(facts.path) ||
        !listed ||
        listed.prunable ||
        listed.branch !== facts.branch
      )
        throw unknown();
    }
    await assertDraft();
    this.sessions.dispose(id);
    const session = await this.sessions.createSession(facts.path, id);
    const baseCommit = await this.outcomes.headOf(facts.path);
    await assertDraft();
    await this.threads.finishDraftWorktree(id, session.path, facts, baseCommit);
    void this.outcomes.track(facts.path);
    this.status.listChanged();
    await this.status.touch(id);
  }

  async patch(
    id: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; worktree?: WorktreeKeep },
    assertCurrent?: () => void | Promise<void>,
    beforeMutation?: () => Promise<void>,
  ): Promise<ThreadDetail> {
    await assertCurrent?.();
    const row = await this.require(id);
    // Archiving can take the thread's worktree with it; a worktree with uncommitted changes is not removed unasked (409 before anything changes).
    if (patch.archived === true && patch.worktree === 'remove' && row.worktreePath) {
      await this.worktrees.remove(row, { force: false }, undefined, beforeMutation);
    } else if (beforeMutation) {
      await beforeMutation();
    }
    if (patch.title !== undefined && patch.title !== row.title) {
      const before = sessionMtime(row.sessionPath);
      // pi gets the name too, so `pi --resume` shows it. Without a file yet, it waits in our row.
      await this.sessions.setName(id, row.sessionPath, patch.title, assertCurrent);
      // Our own write is not an external change: keep the replay log valid across it.
      const after = sessionMtime(row.sessionPath);
      if (before !== null && after !== null && row.logMtime !== null && row.logMtime >= before) {
        await this.threads.setLogMtime(id, after);
      }
    }
    await assertCurrent?.();
    await this.threads.update(id, { title: patch.title, pinned: patch.pinned, archived: patch.archived });
    this.status.listChanged();
    await this.status.touch(id);
    return await this.detail((await this.threads.get(id)) as ThreadRow);
  }

  /** Deletes the thread and its session file. A thread's worktree stays unless asked (`remove`, only when clean; `force`, whatever it holds). */
  async remove(
    id: string,
    worktree: WorktreeKeep | 'force' = 'keep',
    beforeMutation?: () => Promise<void>,
  ): Promise<void> {
    const row = await this.require(id);
    if ((await this.events.lastRun(id))?.status === 'running') {
      throw new ConflictException('Stop the run before deleting the thread.');
    }
    if (this.deleting.has(id)) throw new ConflictException('This thread is being deleted.');
    this.deleting.add(id);
    try {
      this.sessions.dispose(id);
      await this.protection.release(`thread:${id}`);
      // The mode stays until the thread is gone: a refused worktree removal must not leave it in Bypass.
      if (row.worktreePath && worktree !== 'keep') {
        await this.worktrees.remove(row, { force: worktree === 'force' }, undefined, beforeMutation);
      } else if (beforeMutation) {
        await beforeMutation();
        if ((await this.events.lastRun(id))?.status === 'running') {
          throw new ConflictException('Stop the run before deleting the thread.');
        }
      }
      // A run admitted just before deletion may have opened its session since.
      this.sessions.dispose(id);
      const how = this.sessions.trashSession(row.sessionPath);
      await this.protection.forgetThread(id);
      await this.forget(id);
      this.status.listChanged();
      this.logger.log(`Deleted thread ${id} (${how})`);
    } finally {
      this.deleting.delete(id);
    }
  }

  /** The one way a thread leaves the database, for a delete and for a session file that vanished: its rows, then the listeners (background agents). */
  private async forget(id: string): Promise<void> {
    await this.threads.delete(id);
    this.status.gone(id);
    for (const listener of [...this.deletedListeners]) await listener(id);
  }

  /** Called after a thread was deleted (its background agents go with it). */
  onDeleted(listener: (threadId: string) => void | Promise<void>): () => void {
    this.deletedListeners.add(listener);
    return () => this.deletedListeners.delete(listener);
  }

  /** The whole history into a new thread, or, with `entryId`, only the path from the root to that entry (the tree's "Fork to new thread"). */
  async fork(
    id: string,
    options: { cwd?: string; entryId?: string; reservedId?: string } & ThreadCopyReceipt = {},
  ): Promise<ThreadDetail> {
    if (options.entryId) return this.clone(id, options.entryId, options);
    const targetCwd = options.cwd;
    const row = await this.require(id);
    const cwd = targetCwd ?? row.cwd;
    this.requireDirectory(cwd);
    if (!existsSync(row.sessionPath)) throw new ConflictException('This thread has no messages to fork yet.');
    const session = await this.sessions.forkSession(row.sessionPath, cwd, options.reservedId, options.assertCurrent);
    if (options.reservedId && session.id !== options.reservedId)
      throw new ConflictException('The work session could not be reserved.');
    return this.adopt(session, row, options);
  }

  async clone(id: string, entryId?: string, receipt?: ThreadCopyReceipt): Promise<ThreadDetail> {
    const row = await this.require(id);
    if (!existsSync(row.sessionPath)) throw new ConflictException('This thread has no messages to clone yet.');
    try {
      return await this.adopt(
        await this.sessions.cloneSession(
          row.sessionPath,
          entryId,
          receipt?.assertCurrent,
          receipt ? { expectedCwd: row.sessionCwd, projectCwd: row.cwd } : undefined,
        ),
        row,
        receipt,
      );
    } catch (error) {
      if (error instanceof Error && /not found/i.test(error.message)) throw new NotFoundException(error.message);
      throw error;
    }
  }

  /**
   * `/import`: the history of a session file anywhere on disk becomes a new thread in `cwd`. pi's own import copies the
   * file under its old session id, which would be a second thread with the same id here; a fork writes a new session in
   * `cwd`'s session folder with a fresh id and keeps the source as its parent.
   */
  async importFrom(path: string, cwd: string): Promise<ThreadDetail> {
    this.requireDirectory(cwd);
    if (!existsSync(path) || !statSync(path).isFile())
      throw new BadRequestException(`There is no session file at ${path}.`);
    try {
      return await this.adopt(await this.sessions.forkSession(path, cwd), { sessionPath: path });
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(
        `That file is not a pi session: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** `POST /api/workspaces`: a folder the user opened becomes a known workspace. */
  async addWorkspace(cwd: string): Promise<void> {
    this.requireDirectory(cwd);
    await this.meta.touchWorkspace(cwd);
    this.status.listChanged();
  }

  /** A session file pi wrote becomes a thread; `source` is the thread or file it was copied from. */
  async adopt(
    session: NewPiSession,
    source?: Pick<ThreadRow, 'sessionPath'> & { id?: string },
    receipt?: ThreadCopyReceipt,
  ): Promise<ThreadDetail> {
    await receipt?.assertCurrent?.();
    const sourceId =
      source && (source.id ?? (await this.threads.all()).find((row) => row.sessionPath === source.sessionPath)?.id);
    await receipt?.assertCurrent?.();
    if (sourceId) await this.protection.copy(sourceId, session.id);
    const indexed = await this.threads.get(session.id);
    if (indexed && indexed.sessionPath !== session.path)
      throw new ConflictException('The session ID already belongs to another file.');
    // Publish the copied session and its receipt together before reconciling file facts.
    if (!indexed) {
      await receipt?.assertCurrent?.();
      const draft = {
        id: session.id,
        sessionPath: session.path,
        cwd: session.cwd,
        parentSessionPath: source?.sessionPath,
      };
      if (receipt?.published) await this.threads.publishCopiedDraft(draft, receipt.published);
      else await this.threads.insertDraft(draft);
    }
    const baseCommit = await this.outcomes.headOf(session.cwd);
    await this.threads.setBase(session.id, baseCommit, baseCommit ? 'start' : 'none');
    await this.meta.touchWorkspace(session.cwd);
    // pi has written the file already; pick up its counts, name and preview.
    await this.reconcile();
    return await this.detail((await this.threads.get(session.id)) as ThreadRow);
  }

  // ---- sessions

  /**
   * Opens the thread's pi session (extensions loaded, MCP servers connecting) without running anything: the
   * command list, the model picker and the token meter need it before the first prompt.
   */
  async openSession(id: string): Promise<PiThreadInfo> {
    const row = await this.require(id);
    if (this.deleting.has(id)) throw new ConflictException('This thread is being deleted.');
    // Every caller is admitted, including callers joining an open and reads of an already-open session.
    await this.protection.assertAdmitted(id);
    const { generation } = await this.protection.binding(id);
    let pending = this.openingSessions.get(id);
    if (!pending) {
      pending = (async () => {
        const target = await this.prepareRun(id, row.cwd, { open: true });
        const info = await this.sessions.open(id, {
          cwd: target.cwd,
          sessionPath: target.sessionPath,
          title: target.title,
          leafId: target.leafId,
          ...(target.inWorktree ? { forceCwd: true } : {}),
        });
        await this.sessionOpened(id, info);
        return info;
      })().finally(() => this.openingSessions.delete(id));
      this.openingSessions.set(id, pending);
    }
    const info = await pending;
    // Deletion or a protection change may have happened while preparation/session creation waited.
    if (this.deleting.has(id) || !(await this.threads.get(id)))
      throw new ConflictException('This thread is being deleted.');
    await this.protection.assertGeneration(id, generation);
    return info;
  }

  /** Throws a 404 for a thread the app does not know. */
  async assertExists(id: string): Promise<void> {
    await this.require(id);
  }

  async protectionOf(id: string): Promise<ThreadProtection> {
    await this.require(id);
    return await this.protection.status(id);
  }

  /** Changes the mode of an idle thread: its open session closes, and the next run starts in the new mode. */
  async setProtection(id: string, change: SetThreadProtection): Promise<ThreadProtection> {
    const row = await this.require(id);
    if ((await this.events.lastRun(id))?.status === 'running' || this.sessions.isBusy(id))
      throw new ConflictException('Stop this thread before changing its protection.');
    return await this.protection.set(id, await this.workFolder(row), change, () => this.sessions.dispose(id));
  }

  /** The folder the thread works in, if the thread exists: its worktree while it has one, else the project's folder. */
  async cwdOf(id: string): Promise<string> {
    return await this.workFolder(await this.require(id));
  }

  /** The worktree folders of the threads of a project (a trust answer for the project reaches them). */
  async worktreeFoldersOf(project: string): Promise<string[]> {
    return [
      ...new Set(
        (await this.threads.all())
          .filter((row) => row.cwd === project && row.worktreePath)
          .map((row) => row.worktreePath as string),
      ),
    ];
  }

  /** The project's folder the thread is listed under (the main checkout for a thread in a worktree). */
  async projectOf(id: string): Promise<string> {
    return (await this.require(id)).cwd;
  }

  /** Where pi runs for the row: the worktree folder while it exists; a worktree that was deleted by hand is forgotten and the project's folder takes over. */
  private async workFolder(row: ThreadRow): Promise<string> {
    if (row.worktreePath && !existsSync(row.worktreePath)) {
      await this.threads.clearWorktree(row.id);
      this.sessions.dispose(row.id);
      return row.cwd;
    }
    return workFolderOf(row);
  }

  /** The thread's pi session file (it may not exist yet for a thread without messages). */
  async sessionPathOf(id: string): Promise<string> {
    return (await this.require(id)).sessionPath;
  }

  // ---- the session tree

  /** The session's entries and leaf for the graph; the thread's open session if there is one, else its file. */
  async treeSource(id: string): Promise<PiTreeSource> {
    const row = await this.require(id);
    const valid = row.leafId !== null && row.leafMtime !== null && sessionMtime(row.sessionPath) === row.leafMtime;
    const source = await this.sessions.treeSource(
      row.id,
      row.sessionPath,
      valid ? (row.leafId ?? undefined) : undefined,
    );
    const tree = buildSessionTree(source.entries, source.leafId);
    await this.threads.setForkCount(id, tree.forks, sessionMtime(row.sessionPath));
    return source;
  }

  /** The selected stored branch, without opening the thread or updating its metadata. */
  async readSelectedBranch(
    id: string,
    check?: (entryCount?: number) => void,
    signal?: AbortSignal,
  ): Promise<SelectedBranch & Omit<PiTreeSource, 'entries' | 'leafId'>> {
    try {
      const row = await this.require(id);
      const source = await this.sessions.treeSource(row.id, row.sessionPath, row.leafId ?? undefined, {
        readOnly: true,
        leafMtime: row.leafMtime ?? undefined,
        signal,
      });
      return { ...source, ...selectBranch(source, check) };
    } catch (error) {
      if (error instanceof PiSessionCorruptError) throw new HistoryCorruptError();
      throw error;
    }
  }

  // ---- runs

  /**
   * Called when a run starts. A thread id the app has not seen (a client that makes up its own, or
   * `curl`) becomes a thread in `cwdHint`, with that id as its pi session id.
   */
  async prepareRun(
    threadId: string,
    cwdHint: string,
    options: { open?: boolean; requireExisting?: boolean } = {},
  ): Promise<RunTarget> {
    if (this.deleting.has(threadId)) throw new ConflictException('This thread is being deleted.');
    let row = await this.threads.get(threadId);
    if (row && !options.open && row.messageCount === 0 && (await this.threads.draftWorktree(threadId))) {
      await this.ensureDraftWorktree(threadId);
      row = await this.require(threadId);
    }
    // A verification run is kept as a record after its scratch worktree is removed; without the worktree a run would fall back to the project's folder, which a verification never touches.
    if (
      row &&
      !options.open &&
      (await this.meta.isVerificationThread(threadId)) &&
      (!row.worktreePath || !existsSync(row.worktreePath))
    ) {
      throw new ConflictException(
        'This thread replayed a skill in a scratch worktree that is removed now, so it cannot run again. It stays as the record of that run.',
      );
    }
    if (!row) {
      if (options.requireExisting) throw new NotFoundException('The work chat is unavailable.');
      this.requireDirectory(cwdHint);
      const session = await this.sessions.createSession(cwdHint, threadId);
      await this.threads.insertDraft({
        id: session.id,
        sessionPath: session.path,
        cwd: cwdHint,
        baseCommit: await this.outcomes.headOf(cwdHint),
      });
      await this.meta.touchWorkspace(cwdHint);
      row = (await this.threads.get(threadId)) as ThreadRow;
    } else {
      // A thread that had no message yet starts from the folder as it is when the work begins, not as it was when the empty thread was made.
      await this.outcomes.refreshBase(row);
    }
    // A deletion may have run while this waited above.
    if (this.deleting.has(threadId) || !(await this.threads.get(threadId)))
      throw new ConflictException('This thread is being deleted.');
    void this.outcomes.track(await this.workFolder(row));
    // pi persists a leaf only by appending an entry; the one the app moved to counts while the file is as we left it.
    const leafValid = row.leafId !== null && row.leafMtime !== null && sessionMtime(row.sessionPath) === row.leafMtime;
    return {
      cwd: await this.workFolder(row),
      sessionPath: row.sessionPath,
      title: row.title ?? undefined,
      leafId: leafValid ? (row.leafId ?? undefined) : undefined,
      inWorktree: (await this.workFolder(row)) !== row.sessionCwd,
    };
  }

  /** pi may put a session that did not exist yet at a different path than the one we computed earlier. */
  async sessionOpened(threadId: string, info: PiThreadInfo): Promise<void> {
    const row = await this.threads.get(threadId);
    if (row && info.sessionFile && info.sessionFile !== row.sessionPath) {
      await this.threads.setSessionPath(threadId, info.sessionFile);
    }
  }

  // ---- reconcile

  /** One pass at a time; a call during a pass joins it. */
  reconcile(): Promise<void> {
    this.reconciling ??= this.runReconcile()
      .catch((error) => this.logger.warn(`Reconcile failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => (this.reconciling = undefined));
    return this.reconciling;
  }

  private async runReconcile(): Promise<void> {
    const started = performance.now();
    this.logger.debug('Reconcile scan begin');
    // Only files that are new or moved since the last pass were read; the rest is the index's memory.
    const scan = await this.sessions.scanSessions();
    const scanned = performance.now();
    const scanMs = Math.round(scanned - started);
    this.logger.debug(`Reconcile scan end (${scanMs} ms); upsert begin`);
    const infos = scan.all;
    const seen = new Set<string>();
    let added = 0;
    const lastOpened = new Map<string, number>();
    const changed = new Set(scan.changed);
    // A worktree is not a project: its sessions count for the project it belongs to.
    const projectOfFolder = new Map<string, string>();
    for (const row of await this.threads.all()) {
      if (row.sessionCwd !== row.cwd) projectOfFolder.set(row.sessionCwd, row.cwd);
      if (row.worktreePath) projectOfFolder.set(row.worktreePath, row.cwd);
    }
    for (const info of infos) {
      seen.add(info.id);
      const project = projectOfFolder.get(info.cwd) ?? info.cwd;
      lastOpened.set(project, Math.max(lastOpened.get(project) ?? 0, info.modified));
      if (!changed.has(info)) continue;
      const result = await this.threads.upsertFromSession(
        {
          id: info.id,
          sessionPath: info.path,
          cwd: info.cwd,
          title: info.name,
          preview: info.firstMessage,
          parentSessionPath: info.parentSessionPath,
          messageCount: info.messageCount,
          createdAt: info.created,
          updatedAt: info.modified,
        },
        this.firstPassDone ? null : Date.now(),
      );
      if (result === 'inserted') added += 1;
    }
    for (const [cwd, at] of lastOpened) await this.meta.touchWorkspace(cwd, at, { passive: true });

    // A session file that vanished (deleted with the CLI, say) takes its thread with it. A thread
    // that never had a file is a draft and stays.
    let removed = 0;
    for (const row of await this.threads.all()) {
      if (seen.has(row.id)) continue;
      const exists = await access(row.sessionPath).then(
        () => true,
        () => false,
      );
      if (exists) continue;
      if (row.messageCount === 0 && row.origin === 'app') continue;
      if ((await this.events.lastRun(row.id))?.status === 'running') continue;
      await this.forget(row.id);
      removed += 1;
    }
    const changedFiles = added > 0 || removed > 0 || scan.read > 0;
    // Threads and projects are in the table now: tell the sidebars before the slower measuring below (a first pass over many sessions takes a while).
    if (changedFiles) this.status.listChanged();
    const upserted = performance.now();
    const upsertMs = Math.round(upserted - scanned);
    this.logger.debug(`Reconcile upsert end (${upsertMs} ms); measure begin`);
    await this.refreshForkCountsAndContexts();
    this.firstPassDone = true;
    const measured = performance.now();
    const measureMs = Math.round(measured - upserted);
    this.logger.debug(`Reconcile measure end (${measureMs} ms); status begin`);
    // The file facts of many threads may have moved (a message count, a change from the CLI, a context share): push what changed.
    await this.status.touchAll();
    const finished = performance.now();
    const statusMs = Math.round(finished - measured);
    const elapsedMs = Math.round(finished - started);
    this.logger.debug(`Reconcile status end (${statusMs} ms); complete (${elapsedMs} ms)`);
    // Preserve quiet unchanged passes, but expose slow passes even if no file changed. These are wall
    // durations, not proof of event-loop blockage; async filesystem waits contribute as well.
    if (changedFiles || elapsedMs >= 1000) {
      this.logger.log(
        `Reconciled ${infos.length} sessions in ${elapsedMs} ms (scan ${scanMs}, upsert ${upsertMs}, measure ${measureMs}, status ${statusMs} ms; read ${scan.read}, +${added}, -${removed})`,
      );
    }
    // Worktree folders that were left for a week after a hand off go when they are due (Remove the folder: after 7 days).
    void this.worktrees
      .sweep()
      .catch((error) => this.logger.warn(`Worktree sweep: ${error instanceof Error ? error.message : String(error)}`));
    // A thread that began before the base commit was kept gets an estimate, once: in the background, one git call at a time.
    void this.outcomes
      .estimateBases()
      .catch((error) => this.logger.warn(`Base commits: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * The sidebar's "N forks" needs the tree of every thread, which the session list does not carry, and its context gauge needs the last response
   * of every thread: both come from one read of the session file. A file is read again only when it changed since its numbers were
   * made, one at a time with a breather in between so a first pass over many sessions does not hold up requests. An open session keeps its own
   * numbers current (runs, navigation) and pi knows its context.
   */
  private async refreshForkCountsAndContexts(): Promise<void> {
    for (const row of await this.threads.all()) {
      const mtime = await stat(row.sessionPath).then(
        (info) => Math.floor(info.mtimeMs),
        () => null,
      );
      if (mtime === null) continue;
      const forksCurrent = row.forkCountAt === mtime;
      const contextCurrent = row.contextAt === mtime;
      const lineCurrent = row.lastLineAt === mtime;
      if (forksCurrent && contextCurrent && lineCurrent) continue;
      if (this.sessions.has(row.id)) {
        if (!contextCurrent) await this.threads.setContext(row.id, this.sessions.contextShare(row.id), mtime);
        if (!lineCurrent) {
          const tree = this.sessions.openTree(row.id);
          if (tree) await this.threads.setLastLine(row.id, lastAssistantLine(tree.entries, tree.leafId), mtime);
        }
        continue;
      }
      try {
        const source = await this.sessions.treeSource(row.id, row.sessionPath);
        if (!forksCurrent)
          await this.threads.setForkCount(row.id, buildSessionTree(source.entries, source.leafId).forks, mtime);
        if (!contextCurrent) {
          const sample = lastContext(source.entries, source.leafId);
          const pct = sample
            ? contextPercent(sample.tokens, await this.sessions.modelWindow(sample.provider, sample.model))
            : null;
          await this.threads.setContext(row.id, pct, mtime);
        }
        if (!lineCurrent)
          await this.threads.setLastLine(row.id, lastAssistantLine(source.entries, source.leafId), mtime);
      } catch (error) {
        this.logger.warn(
          `Fork count and context of ${row.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        await this.threads.setForkCount(row.id, row.forkCount, mtime);
        await this.threads.setContext(row.id, row.contextPct, mtime);
        await this.threads.setLastLine(row.id, row.lastLine, mtime);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // ---- mapping

  private async summary(
    row: ThreadRow,
    lookups?: StateLookups,
    learning?: Record<string, string>,
  ): Promise<ThreadSummary> {
    const parent = row.parentSessionPath ? await this.threads.getBySessionPath(row.parentSessionPath) : undefined;
    const state = await this.status.stateOf(row, lookups);
    const sourceThreadId = (learning ?? (await this.meta.learningThreads()))[row.id];
    return {
      instanceId: this.meta.instanceId,
      id: row.id,
      cwd: row.cwd,
      title: row.title,
      preview: row.preview,
      lastLine: row.lastLine,
      pinned: row.pinned,
      archived: row.archived,
      origin: row.origin,
      messageCount: row.messageCount,
      running: state.activity === 'running',
      waiting: state.activity === 'waiting',
      lastRun: state.lastRun,
      parentThreadId: parent?.id ?? null,
      ...(sourceThreadId ? { learning: { sourceThreadId } } : {}),
      ...(this.worktrees.describe(row) ? { worktree: this.worktrees.describe(row) } : {}),
      forkCount: row.forkCount,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastOpenedAt: row.lastOpenedAt,
      state,
    };
  }

  async find(id: string): Promise<ThreadDetail | undefined> {
    const row = await this.threads.get(id);
    return row && (await this.detail(row));
  }

  private async detail(row: ThreadRow): Promise<ThreadDetail> {
    return { ...(await this.summary(row)), sessionPath: row.sessionPath };
  }

  private async require(id: string): Promise<ThreadRow> {
    const row = await this.threads.get(id);
    if (!row) throw new NotFoundException(`Thread ${id} not found.`);
    return row;
  }

  requireDirectory(cwd: string): void {
    if (!isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new BadRequestException(`${cwd} is not an existing absolute folder.`);
    }
  }
}
