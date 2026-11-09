import { createHash } from 'node:crypto';
import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import {
  CHAT_HISTORY_LIMITS,
  type GetStoredToolOutputCall,
  type HistoryItem,
  type ToolOutputPage,
  ToolOutputPageSchema,
} from '@pi-kit/protocol';
import type { HistoryBudget } from './history-budget';
import { HISTORY_CURSOR_PLACEHOLDER } from './history-cursors';
import { HistoryError } from './history-errors';
import { runHistoryJob } from './history-processing';
import { encodeHistoryPatterns } from './history-processing-jobs';
import type { HistoryAccess, HistorySnapshots, HistorySource } from './history-snapshots';

interface StoredMessage {
  role?: string;
  content?: unknown;
  output?: unknown;
  exitCode?: unknown;
  cancelled?: unknown;
  truncated?: unknown;
}

function storedOutput(
  entries: readonly PiSessionEntry[],
  items: HistoryItem[],
  entryId: string,
  budget: HistoryBudget,
) {
  let entry: PiSessionEntry | undefined;
  for (const candidate of entries) {
    budget.check();
    if (candidate.id === entryId) {
      entry = candidate;
      break;
    }
  }
  const message = entry?.type === 'message' ? (entry['message'] as StoredMessage | undefined) : undefined;
  if (message?.role === 'bashExecution' && typeof message.output === 'string') {
    return {
      text: message.output,
      metadata: {
        entryId,
        toolName: 'bash',
        isError: message.cancelled === true || (typeof message.exitCode === 'number' && message.exitCode !== 0),
        storedTruncated: message.truncated === true,
      },
    };
  }
  if (message?.role !== 'toolResult') throw new HistoryError('TOOL_OUTPUT_NOT_AVAILABLE');
  // The visible projection supplies the matching assistant-call association and redacted metadata.
  let metadata: NonNullable<HistoryItem['toolOutputs']>[number] | undefined;
  for (const item of items) {
    budget.check();
    metadata = item.toolOutputs?.find((output) => output.entryId === entryId);
    if (metadata) break;
  }
  if (!metadata) throw new HistoryError('TOOL_OUTPUT_NOT_AVAILABLE');
  if (typeof message.content === 'string') return { text: message.content, metadata };
  const parts: string[] = [];
  let bytes = 0;
  if (Array.isArray(message.content))
    for (const block of message.content as { type?: string; text?: unknown }[]) {
      budget.check();
      if (block?.type === 'text' && typeof block.text === 'string') {
        bytes += Buffer.byteLength(block.text);
        budget.check(0, bytes);
        parts.push(block.text);
      }
    }
  if (!parts.length) throw new HistoryError('TOOL_OUTPUT_NOT_AVAILABLE');
  // Logical stored text follows the adapter: direct ordered concatenation, no media placeholders or separators.
  return { text: parts.join(''), metadata };
}

/** Reads only an explicitly requested, actually stored output inside the authorized frozen prefix. */
export class StoredToolOutputService {
  constructor(
    private readonly snapshots: HistorySnapshots,
    private readonly source: HistorySource<PiSessionEntry>,
  ) {}

  async get(access: HistoryAccess, call: GetStoredToolOutputCall): Promise<ToolOutputPage> {
    const { chatRef, entryId, cursor } = call.params;
    const read = await this.snapshots.open(access, this.source, chatRef, 'getStoredToolOutput', { entryId }, cursor);
    const stored = storedOutput(read.entries, read.items, entryId, read.budget);
    read.budget.check(0, Buffer.byteLength(stored.text));
    // Preserve stored code units too: UTF-8 would collapse distinct lone surrogates to the same replacement byte.
    const proof = createHash('sha256').update(stored.text, 'utf16le').digest('base64url');
    if (read.proof !== undefined && read.proof !== proof) throw new HistoryError('HISTORY_CHANGED');
    let page: ToolOutputPage;
    try {
      const chunk = await runHistoryJob(
        'storedToolChunk',
        { original: stored.text, offset: read.offset, patterns: encodeHistoryPatterns(read.patterns) },
        read.budget,
      );
      const candidate = {
        chatRef,
        snapshotId: read.snapshotId,
        ...stored.metadata,
        ...chunk,
        offset: read.offset,
        ...(chunk.complete ? {} : { nextCursor: HISTORY_CURSOR_PLACEHOLDER }),
      };
      if (
        Buffer.byteLength(JSON.stringify({ v: 1, callId: call.callId, ok: true, result: candidate })) >
        CHAT_HISTORY_LIMITS.replyBytes
      )
        throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
      const parsed = ToolOutputPageSchema.safeParse(candidate);
      if (!parsed.success) throw new HistoryError('HISTORY_CORRUPT');
      page = parsed.data;
    } catch (error) {
      // Worker failure must not hide access revocation or source changes during its await.
      await this.snapshots.finish(read);
      throw error;
    }
    const nextCursor = await this.snapshots.finish(
      read,
      page.complete ? undefined : { offset: page.nextOffset, proof },
    );
    return nextCursor ? { ...page, nextCursor } : page;
  }
}
