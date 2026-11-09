import { CHAT_HISTORY_LIMITS } from '@pi-kit/protocol';
import { HistoryError } from './history-errors';

export class HistoryBudget {
  private readonly deadline: number;
  readonly signal: AbortSignal;

  constructor(milliseconds: number = CHAT_HISTORY_LIMITS.scanMilliseconds) {
    this.deadline = performance.now() + milliseconds;
    this.signal = AbortSignal.timeout(milliseconds);
  }

  check(entryCount = 0, textBytes = 0): void {
    if (
      this.signal.aborted ||
      performance.now() >= this.deadline ||
      entryCount > CHAT_HISTORY_LIMITS.scanEntries ||
      textBytes > CHAT_HISTORY_LIMITS.scanTextBytes
    ) {
      throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
    }
  }

  remainingMilliseconds(): number {
    return Math.max(0, Math.ceil(this.deadline - performance.now()));
  }

  async wait<T>(read: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new HistoryError('HISTORY_LIMIT_EXCEEDED')),
            Math.max(0, this.deadline - performance.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
