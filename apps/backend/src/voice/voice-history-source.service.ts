import { Injectable } from '@nestjs/common';
import type { ChatRef, RedactionPattern } from '@pi-kit/protocol';
import { VoiceHistoryRepository, type VoiceHistoryEntry } from '../db/voice-history.repository';
import { VoiceWriteRejected } from '../db/voice-session-write-guard';
import type { HistoryBudget } from '../threads/history-budget';
import { HistoryError } from '../threads/history-errors';
import { runHistoryJob } from '../threads/history-processing';
import { encodeHistoryPatterns } from '../threads/history-processing-jobs';
import type { HistorySource } from '../threads/history-snapshots';

/** Voice owns selection. T14 supplies this reader to the shared pure paging policy after authenticated dispatch. */
@Injectable()
export class VoiceHistorySource implements HistorySource<VoiceHistoryEntry> {
  constructor(private readonly history: VoiceHistoryRepository) {}

  async read(chatRef: ChatRef, budget: HistoryBudget) {
    if (chatRef.type !== 'voice') throw new HistoryError('WRONG_CHAT_TYPE');
    const ref = { instanceId: chatRef.instanceId, voiceChatId: chatRef.voiceChatId };
    const read = async () => {
      try {
        return (await this.history.read(ref, (entries, bytes) => budget.check(entries, bytes))).entries;
      } catch (error) {
        if (error instanceof VoiceWriteRejected) throw new HistoryError('NOT_FOUND');
        throw error;
      }
    };
    const entries = await read();
    return {
      identity: { session: `${chatRef.instanceId}:${chatRef.voiceChatId}` },
      // No global edit generation: a mutation after a frozen prefix must not invalidate that prefix.
      generation: 0,
      entries,
      verifyPrefix: async (prefix: readonly VoiceHistoryEntry[]) => {
        const current = await read();
        if (
          current.length < prefix.length ||
          prefix.some(
            (entry, index) =>
              entry.id !== current[index].id ||
              entry.revision !== current[index].revision ||
              entry.state !== current[index].state,
          )
        )
          throw new HistoryError('HISTORY_CHANGED');
      },
    };
  }

  capture(entries: readonly VoiceHistoryEntry[], budget: HistoryBudget): readonly VoiceHistoryEntry[] {
    budget.check(entries.length);
    return structuredClone(entries);
  }

  revision(entry: VoiceHistoryEntry): number {
    return entry.revision;
  }

  project(entries: readonly VoiceHistoryEntry[], patterns: readonly RedactionPattern[], budget: HistoryBudget) {
    return runHistoryJob(
      'projectPresentation',
      {
        items: entries.flatMap((entry) => (entry.item ? [entry.item] : [])),
        patterns: encodeHistoryPatterns(patterns),
      },
      budget,
    );
  }
}
