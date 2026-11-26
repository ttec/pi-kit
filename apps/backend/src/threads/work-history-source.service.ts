import { Injectable, NotFoundException } from '@nestjs/common';
import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import type { ChatRef, RedactionPattern } from '@pi-kit/protocol';
import { HistoryMetadataRepository } from '../db/history-metadata.repository';
import { PiHistoryFileError } from '../pi/history-file-reader';
import { historyFileIdentity, PiSessionService } from '../pi/pi-session.service';
import type { HistoryBudget } from './history-budget';
import { HistoryError } from './history-errors';
import { runHistoryJob } from './history-processing';
import { encodeHistoryPatterns } from './history-processing-jobs';
import { captureHistoryEntries } from './history-processing-transfer';
import type { HistorySource } from './history-snapshots';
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
    const generation = await this.metadata.generation(threadId);
    const { path, fileIdentity, sessionId, entries, verifyPersistedPrefix } = await this.threads
      .readSelectedBranch(threadId, (count) => budget.check(count), budget.signal)
      .catch(asHistoryError);
    budget.check();
    const assertCurrent = async () => {
      if (
        this.sessions.isNavigatingTree(threadId) ||
        generation !== (await this.metadata.generation(threadId)) ||
        (path && historyFileIdentity(path) !== fileIdentity)
      )
        throw new HistoryError('HISTORY_CHANGED');
    };
    return {
      identity: { session: JSON.stringify([path, sessionId]), file: fileIdentity },
      generation,
      entries,
      assertCurrent,
      verifyPrefix:
        verifyPersistedPrefix &&
        ((entries: readonly PiSessionEntry[]) =>
          verifyPersistedPrefix(entries, budget.signal, () => budget.check()).catch(asHistoryError)),
    };
  }

  capture(entries: readonly PiSessionEntry[], budget: HistoryBudget): readonly PiSessionEntry[] {
    return captureHistoryEntries(entries, budget);
  }

  project(entries: readonly PiSessionEntry[], patterns: readonly RedactionPattern[], budget: HistoryBudget) {
    return runHistoryJob('projectVisible', { entries, patterns: encodeHistoryPatterns(patterns) }, budget);
  }
}
