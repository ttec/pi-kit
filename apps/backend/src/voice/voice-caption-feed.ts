import { randomUUID } from 'node:crypto';
import { VoiceCaptionStreamEventSchema, type SessionRef, type VoiceCaptionStreamEvent } from '@pi-kit/protocol';

const maximumFragments = 128;

/** One bounded latest-value stream for the current desktop surface. */
export class VoiceCaptionFeed {
  private readonly latest = new Map<string, VoiceCaptionStreamEvent>();
  private listener?: { send(event: VoiceCaptionStreamEvent): boolean; close(): void };
  private seq = 0;

  constructor(private readonly session: SessionRef) {}

  publish(payload: VoiceCaptionStreamEvent['payload']): void {
    const previous = this.latest.get(payload.utteranceId)?.payload;
    if (
      previous &&
      (previous.phase === 'final' ||
        payload.revision < previous.revision ||
        (payload.phase === 'partial' && payload.revision === previous.revision))
    )
      return;
    const event = VoiceCaptionStreamEventSchema.parse({
      v: 1,
      eventId: randomUUID(),
      session: this.session,
      seq: ++this.seq,
      type: 'captionUpdated',
      payload,
    });
    this.latest.delete(payload.utteranceId);
    this.latest.set(payload.utteranceId, event);
    if (this.latest.size > maximumFragments) {
      const oldest = this.latest.keys().next().value;
      if (oldest !== undefined) this.latest.delete(oldest);
    }
    if (this.listener) this.deliver(event);
  }

  subscribe(afterSeq: number, send: (event: VoiceCaptionStreamEvent) => boolean, close: () => void): () => void {
    this.disconnect();
    const listener = { send, close };
    this.listener = listener;
    for (const event of this.latest.values()) {
      if (event.seq > afterSeq && !this.deliver(event)) break;
    }
    return () => {
      if (this.listener === listener) this.disconnect();
    };
  }

  close(): void {
    this.disconnect();
    this.latest.clear();
  }

  private deliver(event: VoiceCaptionStreamEvent): boolean {
    try {
      if (this.listener?.send(event)) return true;
    } catch {
      // A disconnected caption reader cannot change a transcript write outcome.
    }
    this.disconnect();
    return false;
  }

  private disconnect(): void {
    const listener = this.listener;
    this.listener = undefined;
    try {
      listener?.close();
    } catch {
      // The stream may already be closed by its reader.
    }
  }
}
