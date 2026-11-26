import { z } from 'zod';
import {
  ChatRefSchema,
  DeliveryStatusSchema,
  VoiceCursorSchema,
  VoiceContextFreeErrorSchema,
  VoiceDateTimeSchema,
  VoiceIdSchema,
  VoiceRevisionSchema,
  VoiceThreadRefSchema,
  compareVoiceDateTimes,
  utf8Length,
  voiceCallSchema,
  voiceReplySchema,
  voiceTextSchema,
} from './voice-contract-core';

export const CHAT_HISTORY_LIMITS = {
  idBytes: 256,
  cursorBytes: 4096,
  latestCount: 10000,
  queryCodePoints: 512,
  contextItems: 5,
  pageItems: 50,
  searchHits: 4,
  searchItems: 44,
  replyBytes: 1024 * 1024,
  toolTextBytes: 32 * 1024,
  scanEntries: 100000,
  scanTextBytes: 64 * 1024 * 1024,
  scanMilliseconds: 10000,
  cursorMilliseconds: 15 * 60 * 1000,
  cursorsPerPrincipal: 100,
  unicodeCaseFoldingVersion: '16.0',
} as const;

const timeRange = z
  .object({
    kind: z.literal('time'),
    from: VoiceDateTimeSchema.optional(),
    to: VoiceDateTimeSchema.optional(),
  })
  .strict()
  .refine((value) => value.from !== undefined || value.to !== undefined, 'Specify at least one bound.')
  .refine(
    (value) => value.from === undefined || value.to === undefined || compareVoiceDateTimes(value.from, value.to) <= 0,
    'The range is reversed.',
  );
const messageRange = z
  .object({
    kind: z.literal('messages'),
    from: VoiceIdSchema.optional(),
    to: VoiceIdSchema.optional(),
  })
  .strict()
  .refine((value) => value.from !== undefined || value.to !== undefined, 'Specify at least one bound.');

/** Both ranges are [from, to). Message-bound existence/order belongs to the authorized selected source. */
export const HistoryRangeSchema = z.discriminatedUnion('kind', [timeRange, messageRange]).meta({ id: 'HistoryRange' });
export type HistoryRange = z.infer<typeof HistoryRangeSchema>;
/** Backward pages progress toward the beginning, with chronological rows and an exclusive item ID bound. */
export const HistorySelectionSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('all') }).strict(),
    z
      .object({ kind: z.literal('latest'), count: z.number().int().min(1).max(CHAT_HISTORY_LIMITS.latestCount) })
      .strict(),
    z.object({ kind: z.literal('range'), range: HistoryRangeSchema }).strict(),
    z.object({ kind: z.literal('backward'), before: VoiceIdSchema.optional() }).strict(),
  ])
  .meta({ id: 'HistorySelection' });
export type HistorySelection = z.infer<typeof HistorySelectionSchema>;

const searchQuery = z
  .string()
  .trim()
  .refine((value) => !/[\uD800-\uDFFF]/u.test(value), 'Use valid Unicode text.')
  .refine(
    (value) => [...value].length >= 1 && [...value].length <= CHAT_HISTORY_LIMITS.queryCodePoints,
    'Use 1–512 Unicode characters.',
  )
  .normalize('NFC');
const contextCount = z.number().int().min(0).max(CHAT_HISTORY_LIMITS.contextItems).default(1);

export const GetHistoryParamsSchema = z
  .object({
    chatRef: ChatRefSchema,
    selection: HistorySelectionSchema,
    cursor: VoiceCursorSchema.optional(),
  })
  .strict()
  .meta({ id: 'GetHistoryParams' });
export type GetHistoryParams = z.infer<typeof GetHistoryParamsSchema>;
export const SearchHistoryParamsSchema = z
  .object({
    chatRef: ChatRefSchema,
    query: searchQuery,
    range: HistoryRangeSchema.optional(),
    before: contextCount,
    after: contextCount,
    cursor: VoiceCursorSchema.optional(),
  })
  .strict()
  .meta({ id: 'SearchHistoryParams' });
export type SearchHistoryParams = z.infer<typeof SearchHistoryParamsSchema>;
export const GetToolOutputParamsSchema = z
  .object({
    chatRef: ChatRefSchema,
    entryId: VoiceIdSchema,
    cursor: VoiceCursorSchema.optional(),
  })
  .strict()
  .meta({ id: 'GetToolOutputParams' });
export type GetToolOutputParams = z.infer<typeof GetToolOutputParamsSchema>;

const storedToolOutput = z
  .object({
    entryId: VoiceIdSchema,
    toolName: z.string().min(1),
    isError: z.boolean(),
    storedTruncated: z.boolean(),
  })
  .strict();
// Untagged v1 handoffs remain readable with their original status semantics.
const legacyHandoff = z
  .object({ requestId: z.uuid(), threadRef: VoiceThreadRefSchema, status: DeliveryStatusSchema })
  .strict();
/** New handoff notes describe ordinary C-D v2 intake/dispatch observations. */
export const HistoryHandoffV2Schema = z.strictObject({
  version: z.literal(2),
  requestId: z.uuid(),
  threadRef: VoiceThreadRefSchema,
  status: z.enum(['queued', 'submitted', 'failed', 'unknown']),
});
const handoff = z.union([HistoryHandoffV2Schema, legacyHandoff]);

export const HistoryItemSchema = z
  .object({
    id: VoiceIdSchema,
    sourceEntryId: VoiceIdSchema,
    type: z.enum(['message', 'agent_report', 'visible_note', 'handoff']),
    role: z.enum(['user', 'assistant', 'system']),
    text: voiceTextSchema(CHAT_HISTORY_LIMITS.replyBytes, true),
    timestamp: VoiceDateTimeSchema.optional(),
    hasNonText: z.literal(true).optional(),
    agent: z.object({ id: VoiceIdSchema, name: z.string().optional() }).strict().optional(),
    handoff: handoff.optional(),
    workTargetChange: z
      .strictObject({
        previous: z.string().max(200).optional(),
        next: z.string().max(200),
        origin: z.enum(['ui', 'model']),
      })
      .optional(),
    toolOutputs: z.array(storedToolOutput).optional(),
  })
  .strict()
  .meta({ id: 'HistoryItem' });
export type HistoryItem = z.infer<typeof HistoryItemSchema>;

const pageFields = {
  chatRef: ChatRefSchema,
  snapshotId: VoiceIdSchema,
  nextCursor: VoiceCursorSchema.optional(),
};
const historyItems = z
  .array(HistoryItemSchema)
  .max(CHAT_HISTORY_LIMITS.pageItems)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length, 'Item IDs must be unique.');

export const HistoryPageSchema = z
  .object({ ...pageFields, items: historyItems })
  .strict()
  .refine((page) => page.items.length > 0 || page.nextCursor === undefined, 'An empty page has no cursor.')
  .refine(
    (page) => utf8Length(JSON.stringify(page)) <= CHAT_HISTORY_LIMITS.replyBytes,
    'The history page is too large.',
  )
  .meta({ id: 'HistoryPage' });
export type HistoryPage = z.infer<typeof HistoryPageSchema>;

const searchHit = z
  .object({
    id: VoiceIdSchema,
    beforeIds: z.array(VoiceIdSchema).max(CHAT_HISTORY_LIMITS.contextItems),
    afterIds: z.array(VoiceIdSchema).max(CHAT_HISTORY_LIMITS.contextItems),
  })
  .strict();

export const SearchPageSchema = z
  .object({
    ...pageFields,
    items: historyItems.max(CHAT_HISTORY_LIMITS.searchItems),
    hits: z.array(searchHit).max(CHAT_HISTORY_LIMITS.searchHits),
  })
  .strict()
  .superRefine((page, ctx) => {
    const positions = new Map(page.items.map((item, index) => [item.id, index]));
    const referenced = new Set<string>();
    let previousHit = -1;
    for (const [index, hit] of page.hits.entries()) {
      const ids = [...hit.beforeIds, hit.id, ...hit.afterIds];
      const position = positions.get(hit.id);
      const ordered = ids.every((id, offset) => {
        const current = positions.get(id);
        const previous = offset === 0 ? -1 : positions.get(ids[offset - 1]);
        return current !== undefined && previous !== undefined && previous < current;
      });
      if (position === undefined || position <= previousHit || !ordered || new Set(ids).size !== ids.length)
        ctx.addIssue({
          code: 'custom',
          path: ['hits', index],
          message: 'Hits and context must reference ordered, distinct page items.',
        });
      previousHit = position ?? previousHit;
      for (const id of ids) referenced.add(id);
    }
    if (page.items.some((item) => !referenced.has(item.id)))
      ctx.addIssue({ code: 'custom', path: ['items'], message: 'Every item must belong to a hit or its context.' });
    if (page.hits.length === 0 && page.nextCursor !== undefined)
      ctx.addIssue({ code: 'custom', path: ['nextCursor'], message: 'An empty search has no cursor.' });
    if (utf8Length(JSON.stringify(page)) > CHAT_HISTORY_LIMITS.replyBytes)
      ctx.addIssue({ code: 'custom', message: 'The search page is too large.' });
  })
  .meta({ id: 'SearchPage' });
export type SearchPage = z.infer<typeof SearchPageSchema>;

export const ToolOutputPageSchema = z
  .object({
    ...pageFields,
    ...storedToolOutput.shape,
    text: voiceTextSchema(CHAT_HISTORY_LIMITS.toolTextBytes, true),
    offset: VoiceRevisionSchema,
    nextOffset: VoiceRevisionSchema,
    complete: z.boolean(),
  })
  .strict()
  .refine((page) => page.nextOffset >= page.offset, 'Stored offsets cannot go backwards.')
  .refine(
    (page) =>
      page.complete ? page.nextCursor === undefined : page.nextCursor !== undefined && page.nextOffset > page.offset,
    'The cursor must agree with completion and advance the stored offset.',
  )
  .refine((page) => utf8Length(JSON.stringify(page)) <= CHAT_HISTORY_LIMITS.replyBytes, 'The tool page is too large.')
  .meta({ id: 'ToolOutputPage' });
export type ToolOutputPage = z.infer<typeof ToolOutputPageSchema>;

export const GetChatHistoryCallSchema = voiceCallSchema('getChatHistory', GetHistoryParamsSchema).meta({
  id: 'GetChatHistoryCall',
});
export const SearchChatHistoryCallSchema = voiceCallSchema('searchChatHistory', SearchHistoryParamsSchema).meta({
  id: 'SearchChatHistoryCall',
});
export const GetStoredToolOutputCallSchema = voiceCallSchema('getStoredToolOutput', GetToolOutputParamsSchema).meta({
  id: 'GetStoredToolOutputCall',
});
export const GetChatHistoryReplySchema = voiceReplySchema(
  HistoryPageSchema,
  VoiceContextFreeErrorSchema,
  CHAT_HISTORY_LIMITS.replyBytes,
).meta({
  id: 'GetChatHistoryReply',
});
export const SearchChatHistoryReplySchema = voiceReplySchema(
  SearchPageSchema,
  VoiceContextFreeErrorSchema,
  CHAT_HISTORY_LIMITS.replyBytes,
).meta({
  id: 'SearchChatHistoryReply',
});
export const GetStoredToolOutputReplySchema = voiceReplySchema(
  ToolOutputPageSchema,
  VoiceContextFreeErrorSchema,
  CHAT_HISTORY_LIMITS.replyBytes,
).meta({ id: 'GetStoredToolOutputReply' });

export type GetChatHistoryCall = z.infer<typeof GetChatHistoryCallSchema>;
export type SearchChatHistoryCall = z.infer<typeof SearchChatHistoryCallSchema>;
export type GetStoredToolOutputCall = z.infer<typeof GetStoredToolOutputCallSchema>;
export type GetChatHistoryReply = z.infer<typeof GetChatHistoryReplySchema>;
export type SearchChatHistoryReply = z.infer<typeof SearchChatHistoryReplySchema>;
export type GetStoredToolOutputReply = z.infer<typeof GetStoredToolOutputReplySchema>;
