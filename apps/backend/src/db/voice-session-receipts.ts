import type { SessionRef, VoicePluginSessionEvent } from '@pi-kit/protocol';
import { SessionRefSchema, VoiceFinishSessionParamsSchema, VoiceRevisionSchema } from '@pi-kit/protocol';
import type { AsyncSqlite } from './async-sqlite';
import { z } from 'zod';

export const voiceStoredPositionsSchema = z.strictObject({
  persistedStateRevision: VoiceRevisionSchema,
  persistedHistorySeq: VoiceRevisionSchema,
});
export const voiceFinishReceiptSchema = z.strictObject({
  session: SessionRefSchema,
  checkpoint: z.strictObject({ revision: VoiceRevisionSchema.min(1), throughHistorySeq: VoiceRevisionSchema }),
  history: z.strictObject({ closedThroughSeq: VoiceRevisionSchema, reservedThroughSeq: VoiceRevisionSchema }),
  events: z.strictObject({ contiguousThroughSeq: VoiceRevisionSchema, receivedThroughSeq: VoiceRevisionSchema }),
});
export type VoiceFinishClaim = z.infer<typeof VoiceFinishSessionParamsSchema>;
export type VoiceLifecycleEvent = Extract<VoicePluginSessionEvent, { type: 'pluginReady' | 'pluginFailed' }>;

/**
 * T13 implements this port using its committed checkpoint/history/sequence records on this exact connection.
 * There is deliberately no default provider. Domain callers cannot supply receipts to finishSession.
 * Closed history includes every reserved position; events cover every received sequence, including the tail.
 */
export abstract class VoiceSessionReceiptReader {
  abstract completeLifecycle(connection: AsyncSqlite, session: SessionRef, event: VoiceLifecycleEvent): Promise<void>;
  abstract positions(connection: AsyncSqlite, session: SessionRef): Promise<z.infer<typeof voiceStoredPositionsSchema>>;
  abstract finishReceipt(
    connection: AsyncSqlite,
    session: SessionRef,
    claim: VoiceFinishClaim,
  ): Promise<z.infer<typeof voiceFinishReceiptSchema> | undefined>;
}
