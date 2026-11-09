import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { CHAT_HISTORY_LIMITS } from '@pi-kit/protocol';
import { HistoryError } from './history-errors';

/** The shape and exact encoded length of an issued cursor, for sizing a reply before publication. */
export const HISTORY_CURSOR_PLACEHOLDER = `${'A'.repeat(32)}.${'A'.repeat(43)}`;
const cursorShape = /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/;

export interface HistoryCursorPosition {
  readonly offset: number;
  readonly proof?: string;
}

export interface HistoryCursorSnapshot {
  readonly principalId: string;
  readonly binding: string;
  readonly snapshotId: string;
  readonly identity: { session: string; file?: string };
  readonly generation: number;
  readonly anchor: string | undefined;
  readonly entries: number;
  readonly itemCount: number;
  readonly digest: string;
  readonly policy: string;
}

export interface HistoryCursorState extends HistoryCursorPosition {
  readonly id: string;
  readonly snapshot: HistoryCursorSnapshot;
  readonly expiresAt: number;
  nextToken?: string;
}

/** One store per backend, shared by all history operations. A restart retains only the signing key. */
export class HistoryCursorStore {
  private readonly states = new Map<string, HistoryCursorState>();
  private readonly byPrincipal = new Map<string, Set<string>>();

  constructor(
    private readonly key: Buffer,
    private readonly now = () => performance.now(),
  ) {}

  resolve(token: string, binding: string): HistoryCursorState {
    if (token.length !== HISTORY_CURSOR_PLACEHOLDER.length || !cursorShape.test(token)) {
      throw new HistoryError('INVALID_CURSOR');
    }
    const [id, signature] = token.split('.');
    if (!timingSafeEqual(Buffer.from(signature, 'ascii'), Buffer.from(this.sign(id), 'ascii'))) {
      throw new HistoryError('INVALID_CURSOR');
    }
    this.prune();
    const state = this.states.get(id);
    if (!state) throw new HistoryError('CURSOR_EXPIRED');
    if (state.snapshot.binding !== binding) throw new HistoryError('CURSOR_MISMATCH');
    return state;
  }

  assertLive(state: HistoryCursorState): void {
    if (this.now() >= state.expiresAt || this.states.get(state.id) !== state) throw new HistoryError('CURSOR_EXPIRED');
  }

  advance(snapshot: HistoryCursorSnapshot, position: HistoryCursorPosition, previous?: HistoryCursorState): string {
    if (previous) {
      this.assertLive(previous);
      if (previous.nextToken) return previous.nextToken;
    }
    this.prune();
    const id = randomBytes(24).toString('base64url');
    const token = `${id}.${this.sign(id)}`;
    const { principalId } = snapshot;
    const held = this.byPrincipal.get(principalId) ?? new Set<string>();
    if (held.size >= CHAT_HISTORY_LIMITS.cursorsPerPrincipal) {
      const [oldest] = held;
      this.remove(oldest, principalId);
    }
    this.states.set(id, {
      ...position,
      id,
      snapshot,
      expiresAt: previous?.expiresAt ?? this.now() + CHAT_HISTORY_LIMITS.cursorMilliseconds,
    });
    held.add(id);
    this.byPrincipal.set(principalId, held);
    if (previous) previous.nextToken = token;
    return token;
  }

  private sign(id: string): string {
    return createHmac('sha256', this.key).update(id).digest('base64url');
  }

  private prune(): void {
    const now = this.now();
    for (const [id, state] of this.states) {
      if (now >= state.expiresAt) this.remove(id, state.snapshot.principalId);
    }
  }

  private remove(id: string, principal: string): void {
    this.states.delete(id);
    const held = this.byPrincipal.get(principal);
    held?.delete(id);
    if (held?.size === 0) this.byPrincipal.delete(principal);
  }
}
