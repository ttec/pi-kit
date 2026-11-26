import { createHash } from 'node:crypto';
import {
  SessionRefSchema,
  VoicePluginSessionEventSchema,
  type SessionRef,
  type VoicePluginSessionEvent,
} from '@pi-kit/protocol';
import type { AsyncSqlite } from './async-sqlite';

export class VoiceRecordConflict extends Error {
  constructor(
    readonly code:
      | 'ID_CONFLICT'
      | 'REVISION_CONFLICT'
      | 'HISTORY_INCOMPLETE'
      | 'STATE_INCOMPATIBLE'
      | 'INPUT_NOT_FOUND'
      | 'EVENT_NOT_OBSERVED',
    readonly currentRevision?: number,
  ) {
    super(code);
  }
}

export function canonicalVoiceJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry,
  );
}

export function sameVoiceSession(a: SessionRef, b: SessionRef): boolean {
  return canonicalVoiceJson(SessionRefSchema.parse(a)) === canonicalVoiceJson(SessionRefSchema.parse(b));
}

export function eventFingerprint(event: VoicePluginSessionEvent): string {
  return createHash('sha256')
    .update(canonicalVoiceJson(VoicePluginSessionEventSchema.parse(event)))
    .digest('hex');
}

/** Internal completion participates in the operation transaction; observation never implies completion. */
export async function completeVoiceEvent(
  connection: AsyncSqlite,
  session: SessionRef,
  event: VoicePluginSessionEvent,
  type: VoicePluginSessionEvent['type'],
  payload: unknown,
): Promise<void> {
  const parsed = VoicePluginSessionEventSchema.parse(event);
  if (
    !sameVoiceSession(parsed.session, session) ||
    parsed.type !== type ||
    canonicalVoiceJson(parsed.payload) !== canonicalVoiceJson(payload)
  )
    throw new VoiceRecordConflict('ID_CONFLICT');
  const result = await connection
    .prepare(
      'UPDATE voice_received_events SET completed = 1 WHERE session_id = ? AND seq = ? AND event_id = ? AND fingerprint = ?',
    )
    .run(session.sessionId, parsed.seq, parsed.eventId, eventFingerprint(parsed));
  if (result.changes !== 1) throw new VoiceRecordConflict('EVENT_NOT_OBSERVED');
}
