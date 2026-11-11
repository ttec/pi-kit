import type { SessionRef } from '@pi-kit/protocol';

export interface LiveTranscriptUpdate {
  readonly utteranceId: string;
  readonly role: 'user' | 'assistant';
  readonly blockOrder: number;
  readonly fragmentOrder: number;
  readonly text: string;
  readonly revision: number;
  readonly phase: 'partial' | 'final';
}

interface StorageReceipt {
  readonly utteranceId: string;
  readonly messageId: string;
  readonly revision: number;
}

export type LiveTranscriptEvent =
  ({ readonly type: 'updated' } & LiveTranscriptUpdate) | ({ readonly type: 'stored' } & StorageReceipt);

export type LiveTranscript = ReadonlyMap<
  string,
  {
    readonly caption?: LiveTranscriptUpdate;
    readonly stored?: StorageReceipt;
  }
>;

export interface LiveVoiceTranscript {
  readonly session: SessionRef;
  readonly fragments: LiveTranscript;
  readonly retired: boolean;
}

const maximumFragments = 512;

/** Caption text replaces the previous revision. A receipt can arrive before its caption. */
export function updateLiveTranscript(live: LiveTranscript | undefined, event: LiveTranscriptEvent): LiveTranscript {
  const current: LiveTranscript = live ?? new Map();
  const previous = current.get(event.utteranceId);
  const next = new Map(current);
  if (event.type === 'stored') {
    if (
      previous?.stored &&
      (event.messageId !== previous.stored.messageId || event.revision <= previous.stored.revision)
    )
      return current;
    next.set(event.utteranceId, { ...previous, stored: event });
  } else {
    const caption = previous?.caption;
    if (
      caption &&
      (caption.role !== event.role ||
        caption.blockOrder !== event.blockOrder ||
        caption.fragmentOrder !== event.fragmentOrder ||
        event.revision < caption.revision ||
        (event.phase === 'partial' && caption.phase === 'final') ||
        (event.phase === caption.phase && event.revision === caption.revision))
    )
      return current;
    next.set(event.utteranceId, { ...previous, caption: event });
  }

  if (next.size > maximumFragments) {
    const oldest = next.keys().next().value;
    if (oldest !== undefined) next.delete(oldest);
  }
  return next;
}

export function storedLiveTranscript(live: LiveVoiceTranscript): LiveVoiceTranscript {
  const fragments = new Map([...live.fragments].filter(([, value]) => value.caption && value.stored));
  return { ...live, fragments };
}
