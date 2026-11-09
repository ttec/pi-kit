import type { SessionRef, VoicePluginSessionEvent } from '@pi-kit/protocol';
import { SessionRefSchema, VoiceFinishSessionParamsSchema, VoiceRevisionSchema } from '@pi-kit/protocol';
import type Database from 'better-sqlite3-multiple-ciphers';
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
  abstract completeLifecycle(connection: Database.Database, session: SessionRef, event: VoiceLifecycleEvent): void;
  abstract positions(connection: Database.Database, session: SessionRef): z.infer<typeof voiceStoredPositionsSchema>;
  abstract finishReceipt(
    connection: Database.Database,
    session: SessionRef,
    claim: VoiceFinishClaim,
  ): z.infer<typeof voiceFinishReceiptSchema> | undefined;
}
