import { Injectable, NotFoundException } from '@nestjs/common';
import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import type { ChatRef, RedactionPattern } from '@pi-kit/protocol';
import { HistoryMetadataRepository } from '../db/history-metadata.repository';
import { PiHistoryFileError } from '../pi/history-file-reader';
import { historyFileIdentity, PiSessionService } from '../pi/pi-session.service';
import type { HistoryBudget } from './history-budget';
import { HistoryError } from './history-errors';
import type { HistorySource } from './history-snapshots';
import { projectVisibleHistory } from './selected-branch';
import { ThreadsService } from './threads.service';

function asHistoryError(error: unknown): never {
  if (error instanceof NotFoundException) throw new HistoryError('NOT_FOUND');
  if (error instanceof PiHistoryFileError) {
    const codes = {
      changed: 'HISTORY_CHANGED',
      corrupt: 'HISTORY_CORRUPT',
      limit: 'HISTORY_LIMIT_EXCEEDED',
      storage: 'STORAGE_FAILED',
    } as const;
    throw new HistoryError(codes[error.reason]);
  }
  throw error;
}

@Injectable()
export class WorkHistorySource implements HistorySource<PiSessionEntry> {
  constructor(
    private readonly threads: ThreadsService,
    private readonly sessions: PiSessionService,
    private readonly metadata: HistoryMetadataRepository,
  ) {}

  async read(chatRef: ChatRef, budget: HistoryBudget) {
    if (chatRef.type !== 'work') throw new HistoryError('WRONG_CHAT_TYPE');
    const { threadId } = chatRef;
    if (this.sessions.isNavigatingTree(threadId)) throw new HistoryError('HISTORY_CHANGED');
    const generation = this.metadata.generation(threadId);
    const branch = await this.threads
      .readSelectedBranch(threadId, (count) => budget.check(count), budget.signal)
      .catch(asHistoryError);
    budget.check();
    const verifyPersistedPrefix = branch.verifyPersistedPrefix;
    const assertCurrent = () => {
      if (
        this.sessions.isNavigatingTree(threadId) ||
        generation !== this.metadata.generation(threadId) ||
        (branch.path && historyFileIdentity(branch.path) !== branch.fileIdentity)
      )
        throw new HistoryError('HISTORY_CHANGED');
    };
    return {
      identity: { session: JSON.stringify([branch.path, branch.sessionId]), file: branch.fileIdentity },
      generation,
      entries: branch.entries,
      assertCurrent,
      verifyPrefix:
        verifyPersistedPrefix &&
        ((entries: readonly PiSessionEntry[]) =>
          verifyPersistedPrefix(entries, budget.signal, () => budget.check()).catch(asHistoryError)),
    };
  }

  project(entries: readonly PiSessionEntry[], patterns: readonly RedactionPattern[], budget: HistoryBudget) {
    try {
      return projectVisibleHistory(entries, patterns, (bytes) => budget.check(0, bytes));
    } catch (error) {
      if (error instanceof HistoryError) throw error;
      throw new HistoryError('HISTORY_CORRUPT');
    }
  }
}
