import {
  CHAT_HISTORY_LIMITS,
  compareVoiceDateTimes,
  type HistoryItem,
  type HistoryRange,
  type SearchPage,
} from '@pi-kit/protocol';
import type { HistoryBudget } from './history-budget';
import { HistoryError } from './history-errors';
import { foldUnicodeCase } from './unicode-case-folding';

export function inHistoryRange(items: HistoryItem[], range: HistoryRange, budget: HistoryBudget): HistoryItem[] {
  if (range.kind === 'time') {
    return items.filter(({ timestamp }) => {
      budget.check();
      return (
        timestamp !== undefined &&
        (range.from === undefined || compareVoiceDateTimes(timestamp, range.from) >= 0) &&
        (range.to === undefined || compareVoiceDateTimes(timestamp, range.to) < 0)
      );
    });
  }
  const from = range.from === undefined ? 0 : items.findIndex(({ id }) => id === range.from);
  const to = range.to === undefined ? items.length : items.findIndex(({ id }) => id === range.to);
  if (from < 0 || to < from) throw new HistoryError('INVALID_RANGE');
  return items.slice(from, to);
}

export function searchPositions(items: HistoryItem[], foldedQuery: string, budget: HistoryBudget): number[] {
  const positions: number[] = [];
  for (const [index, item] of items.entries()) {
    budget.check();
    if (containsFoldedText(item.text, foldedQuery, budget)) positions.push(index);
  }
  return positions;
}

/** Keep the case-folded working string bounded, including matches across chunk boundaries. */
function containsFoldedText(text: string, query: string, budget: HistoryBudget): boolean {
  const normalized = text.normalize('NFC');
  let suffix = '';
  for (let start = 0; start < normalized.length;) {
    budget.check();
    let end = Math.min(normalized.length, start + 4096);
    const following = normalized.charCodeAt(end);
    if (following >= 0xdc00 && following <= 0xdfff) end++;
    const folded = suffix + foldUnicodeCase(normalized.slice(start, end));
    if (folded.includes(query)) return true;
    suffix = folded.slice(Math.max(0, folded.length - query.length + 1));
    start = end;
  }
  return false;
}

export function searchContext(
  items: HistoryItem[],
  positions: readonly number[],
  before: number,
  after: number,
): Pick<SearchPage, 'items' | 'hits'> {
  const context = new Set<number>();
  const hits = positions.map((index) => {
    const start = Math.max(0, index - before);
    const end = Math.min(items.length, index + after + 1);
    for (let position = start; position < end; position++) context.add(position);
    return {
      id: items[index].id,
      beforeIds: items.slice(start, index).map(({ id }) => id),
      afterIds: items.slice(index + 1, end).map(({ id }) => id),
    };
  });
  return { hits, items: [...context].sort((a, b) => a - b).map((position) => items[position]) };
}

export function fitsHistoryReply(callId: string, page: { items: HistoryItem[] }): boolean {
  let textBytes = 0;
  for (const item of page.items) {
    textBytes += Buffer.byteLength(item.text);
    if (textBytes > CHAT_HISTORY_LIMITS.replyBytes) return false;
  }
  return Buffer.byteLength(JSON.stringify({ v: 1, callId, ok: true, result: page })) <= CHAT_HISTORY_LIMITS.replyBytes;
}
