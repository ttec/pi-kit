import { createHash, randomUUID } from 'node:crypto';
import type { ChatRef, HistoryItem, RedactionPattern } from '@pi-kit/protocol';
import { HistoryBudget } from './history-budget';
import type {
  HistoryCursorPosition,
  HistoryCursorSnapshot,
  HistoryCursorState,
  HistoryCursorStore,
} from './history-cursors';
import { HistoryError } from './history-errors';

const continuation = Symbol('history continuation');

type HistoryOperation = 'getChatHistory' | 'searchChatHistory' | 'getStoredToolOutput';

/** Created only at authenticated ingress. This callback checks current access at the actual owner. */
export interface HistoryAccess {
  authorize(
    chatRef: ChatRef,
  ):
    | { principalId: string; connectionId: string; ownerInstanceId: string }
    | Promise<{ principalId: string; connectionId: string; ownerInstanceId: string }>;
}

interface HistorySourceRead<Entry> {
  identity: HistoryCursorSnapshot['identity'];
  generation: number;
  entries: readonly Entry[];
  assertCurrent?(): void | Promise<void>;
  verifyPrefix?(entries: readonly Entry[]): Promise<void>;
}

export interface HistorySource<Entry extends { id: string }> {
  /** Read the currently selected chain, from root to leaf. */
  read(chatRef: ChatRef, budget: HistoryBudget): Promise<HistorySourceRead<Entry>>;
  /** Own a source's mutable rows before sharing them with projection, proof or output processing. */
  capture?(entries: readonly Entry[], budget: HistoryBudget): readonly Entry[];
  /** A persisted revision of the captured row; absent sources retain their existing prefix digest. */
  revision?(entry: Entry): number;
  /** Project only the supplied prefix, including its source mapping and stored tool metadata. */
  project(
    entries: readonly Entry[],
    patterns: readonly RedactionPattern[],
    budget: HistoryBudget,
  ): HistoryItem[] | Promise<HistoryItem[]>;
}

interface HistoryPolicy {
  patterns: readonly RedactionPattern[];
  identity: string;
}

interface HistoryRead<Entry> {
  entries: readonly Entry[];
  items: HistoryItem[];
  patterns: readonly RedactionPattern[];
  snapshotId: string;
  offset: number;
  proof?: string;
  budget: HistoryBudget;
  [continuation]: {
    snapshot: HistoryCursorSnapshot;
    previous?: HistoryCursorState;
    assertCurrent(): Promise<void>;
    verifyCurrent(): Promise<void>;
  };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry,
  );
}

/** Resolves and compares a frozen prefix without retaining any transcript data between requests. */
export class HistorySnapshots {
  constructor(
    private readonly cursors: HistoryCursorStore,
    private readonly policy: () => HistoryPolicy,
  ) {}

  async open<Entry extends { id: string }>(
    access: HistoryAccess,
    source: HistorySource<Entry>,
    chatRef: ChatRef,
    operation: HistoryOperation,
    normalizedFilter: unknown,
    cursor?: string,
  ): Promise<HistoryRead<Entry>> {
    const budget = new HistoryBudget();
    const { principalId, connectionId, ownerInstanceId } = await access.authorize(chatRef);
    if (ownerInstanceId !== chatRef.instanceId) throw new HistoryError('ACCESS_DENIED');
    const binding = canonicalJson([principalId, connectionId, ownerInstanceId, chatRef, operation, normalizedFilter]);
    const previous = cursor === undefined ? undefined : this.cursors.resolve(cursor, binding);
    const prior = previous?.snapshot;
    const assertAccess = async () => {
      const current = await access.authorize(chatRef);
      if (
        current.principalId !== principalId ||
        current.connectionId !== connectionId ||
        current.ownerInstanceId !== ownerInstanceId
      )
        throw new HistoryError('ACCESS_DENIED');
    };
    let branch: HistorySourceRead<Entry>;
    try {
      branch = await budget.wait(source.read(chatRef, budget));
    } finally {
      await assertAccess();
    }
    if (previous) this.cursors.assertLive(previous);
    budget.check(branch.entries.length);
    const { assertCurrent: assertSourceCurrent, verifyPrefix } = branch;
    await assertSourceCurrent?.();
    const policy = this.policy();
    const selected = prior ? branch.entries.slice(0, prior.entries) : branch.entries;
    const entries = source.capture?.(selected, budget) ?? selected;
    const anchor = entries.at(-1)?.id;
    if (
      prior &&
      (prior.anchor !== anchor ||
        prior.entries !== entries.length ||
        prior.identity.session !== branch.identity.session ||
        prior.identity.file !== branch.identity.file ||
        prior.generation !== branch.generation ||
        prior.policy !== policy.identity)
    )
      throw new HistoryError('HISTORY_CHANGED');

    const assertCurrent = async () => {
      await assertAccess();
      await assertSourceCurrent?.();
      if (this.policy().identity !== policy.identity) throw new HistoryError('HISTORY_CHANGED');
      budget.check();
      if (previous) this.cursors.assertLive(previous);
    };
    const verifyCurrent = async () => {
      await assertCurrent();
      if (verifyPrefix) {
        try {
          await budget.wait(verifyPrefix(entries));
        } finally {
          await assertAccess();
        }
        await assertCurrent();
      }
    };
    let items: HistoryItem[];
    try {
      items = await budget.wait(Promise.resolve(source.project(entries, policy.patterns, budget)));
    } finally {
      await assertAccess();
    }
    await verifyCurrent();
    await assertCurrent();

    const visibleIds = new Set<string>();
    let textBytes = 0;
    for (const item of items) {
      textBytes += Buffer.byteLength(item.text);
      budget.check(0, textBytes);
      if (visibleIds.has(item.id)) throw new HistoryError('HISTORY_CORRUPT');
      visibleIds.add(item.id);
    }
    const hash = createHash('sha256');
    for (const entry of entries) {
      budget.check();
      hash.update(JSON.stringify(entry.id)).update('\n');
      if (source.revision) {
        const revision = source.revision(entry);
        if (!Number.isSafeInteger(revision) || revision < 0) throw new HistoryError('HISTORY_CORRUPT');
        hash.update(JSON.stringify(revision)).update('\n');
      }
    }
    hash.update('\n');
    for (const item of items) {
      budget.check();
      hash.update(canonicalJson(item)).update('\n');
    }
    const digest = hash.digest('base64url');
    if (prior && (prior.itemCount !== items.length || prior.digest !== digest))
      throw new HistoryError('HISTORY_CHANGED');
    budget.check();
    const snapshot = prior ?? {
      principalId,
      binding,
      snapshotId: randomUUID(),
      identity: { ...branch.identity },
      generation: branch.generation,
      anchor,
      entries: entries.length,
      itemCount: items.length,
      digest,
      policy: policy.identity,
    };
    return {
      entries,
      items,
      patterns: policy.patterns,
      snapshotId: snapshot.snapshotId,
      offset: previous?.offset ?? 0,
      proof: previous?.proof,
      budget,
      [continuation]: {
        snapshot,
        previous,
        assertCurrent,
        verifyCurrent,
      },
    };
  }

  async finish<Entry>(read: HistoryRead<Entry>, next?: HistoryCursorPosition): Promise<string | undefined> {
    const { snapshot, previous, assertCurrent, verifyCurrent } = read[continuation];
    await verifyCurrent();
    await assertCurrent();
    return next ? this.cursors.advance(snapshot, next, previous) : undefined;
  }
}
