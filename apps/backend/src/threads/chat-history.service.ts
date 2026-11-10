import {
  CHAT_HISTORY_LIMITS,
  type GetChatHistoryCall,
  type HistoryItem,
  type HistoryPage,
  HistoryPageSchema,
  type HistoryRange,
  HistoryRangeSchema,
  type SearchChatHistoryCall,
  type SearchPage,
  SearchPageSchema,
  SearchHistoryParamsSchema,
} from '@pi-kit/protocol';
import type { HistoryBudget } from './history-budget';
import { HISTORY_CURSOR_PLACEHOLDER } from './history-cursors';
import { HistoryError } from './history-errors';
import { fitsHistoryReply, inHistoryRange, searchContext, searchPositions } from './history-selection';
import type { HistoryAccess, HistorySnapshots, HistorySource } from './history-snapshots';
import { foldUnicodeCase } from './unicode-case-folding';

const searchFilters = SearchHistoryParamsSchema.omit({ cursor: true });

function normalizeRange(range: HistoryRange): HistoryRange {
  const parsed = HistoryRangeSchema.safeParse(range);
  if (!parsed.success) throw new HistoryError('INVALID_RANGE');
  return parsed.data;
}

/** Finds the largest page that fits the actual v1 reply, including a cursor only if more results remain. */
function fitPage<Page extends { items: HistoryItem[]; nextCursor?: string }>(
  callId: string,
  offset: number,
  total: number,
  maximum: number,
  build: (nextOffset: number) => Page,
  budget: HistoryBudget,
): { page: Page; nextOffset?: number } {
  if (offset === total) return { page: build(offset) };
  const end = Math.min(total, offset + maximum);
  // The final candidate may fit without a cursor even if its immediate predecessor would not.
  if (end === total) {
    const final = build(end);
    if (fitsHistoryReply(callId, final)) return { page: final };
  }
  let fitted: { page: Page; nextOffset: number } | undefined;
  for (let nextOffset = offset + 1; nextOffset <= end && nextOffset < total; nextOffset++) {
    budget.check();
    const page = { ...build(nextOffset), nextCursor: HISTORY_CURSOR_PLACEHOLDER };
    if (!fitsHistoryReply(callId, page)) break;
    fitted = { page, nextOffset };
  }
  if (!fitted) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
  return fitted;
}

/** Paging and search operate on the same bounded visible projection for every chat source. */
export class ChatHistoryService<Entry extends { id: string }> {
  constructor(
    private readonly snapshots: HistorySnapshots,
    private readonly source: HistorySource<Entry>,
  ) {}

  async get(access: HistoryAccess, call: GetChatHistoryCall): Promise<HistoryPage> {
    const { chatRef, cursor } = call.params;
    const raw = call.params.selection;
    const selection = raw.kind === 'range' ? { ...raw, range: normalizeRange(raw.range) } : raw;
    const read = await this.snapshots.open(access, this.source, chatRef, call.op, selection, cursor);
    let items = read.items;
    if (selection.kind === 'range') items = inHistoryRange(items, selection.range, read.budget);
    if (selection.kind === 'latest') items = items.slice(-selection.count);
    if (selection.kind === 'backward' && selection.before !== undefined)
      items = inHistoryRange(items, { kind: 'messages', to: selection.before }, read.budget);
    const result = fitPage(
      call.callId,
      read.offset,
      items.length,
      CHAT_HISTORY_LIMITS.pageItems,
      (end) => ({
        chatRef,
        snapshotId: read.snapshotId,
        items:
          selection.kind === 'backward'
            ? items.slice(items.length - end, items.length - read.offset)
            : items.slice(read.offset, end),
      }),
      read.budget,
    );
    const page = HistoryPageSchema.safeParse(result.page);
    if (!page.success) throw new HistoryError('HISTORY_CORRUPT');
    if (!fitsHistoryReply(call.callId, page.data)) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
    const nextCursor = await this.snapshots.finish(
      read,
      result.nextOffset === undefined ? undefined : { offset: result.nextOffset },
    );
    return nextCursor ? { ...page.data, nextCursor } : page.data;
  }

  async search(access: HistoryAccess, call: SearchChatHistoryCall): Promise<SearchPage> {
    const { chatRef, cursor, range: rawRange, ...rawFilters } = call.params;
    const range = rawRange === undefined ? undefined : normalizeRange(rawRange);
    const parsed = searchFilters.safeParse({ chatRef, ...rawFilters, range });
    if (!parsed.success) throw new HistoryError('INVALID_ARGUMENT');
    const { before, after } = parsed.data;
    const query = foldUnicodeCase(parsed.data.query);
    const read = await this.snapshots.open(
      access,
      this.source,
      chatRef,
      call.op,
      { query, range, before, after },
      cursor,
    );
    const items = range ? inHistoryRange(read.items, range, read.budget) : read.items;
    const hits = searchPositions(items, query, read.budget);
    const result = fitPage(
      call.callId,
      read.offset,
      hits.length,
      CHAT_HISTORY_LIMITS.searchHits,
      (end) => ({
        chatRef,
        snapshotId: read.snapshotId,
        ...searchContext(items, hits.slice(read.offset, end), before, after),
      }),
      read.budget,
    );
    const page = SearchPageSchema.safeParse(result.page);
    if (!page.success) throw new HistoryError('HISTORY_CORRUPT');
    if (!fitsHistoryReply(call.callId, page.data)) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
    const nextCursor = await this.snapshots.finish(
      read,
      result.nextOffset === undefined ? undefined : { offset: result.nextOffset },
    );
    return nextCursor ? { ...page.data, nextCursor } : page.data;
  }
}
