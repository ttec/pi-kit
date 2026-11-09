import type { SessionRef, VoiceAudioConnection, VoiceAudioStreamControl } from '@pi-kit/protocol';

export interface VoiceAudioTransportEvents {
  message(kind: 'binary' | 'control', bytes: Uint8Array): void;
  closed(): void;
}

export interface VoiceAudioTransport {
  /** Metadata of this actual admitted physical connection. The transport owns authentication and revocation. */
  readonly connection: VoiceAudioConnection;
  /** Ordered ingress from its authenticated backend peer, with C-A message and backlog limits at the edge. */
  listen(events: VoiceAudioTransportEvents): () => void;
  /**
   * Send an ordered batch of at most two messages on this connection. The adapter permits one write
   * at a time. Resolve only when no bytes from the batch remain buffered for sending, including the
   * socket backlog. Reject on failure or abort. A partial write permanently retires the connection.
   */
  write(messages: readonly (VoiceAudioStreamControl | Uint8Array)[], signal: AbortSignal): Promise<void>;
  /** A lifecycle request on the current admitted connection. Only the backend can advance playback. */
  requestInterruption(signal: AbortSignal): Promise<void>;
  close(): void;
}

/**
 * Each invocation obtains a fresh admission for the same requested live session.
 * The signal cancels admission. Once resolved, the caller owns closing that transport.
 */
export type ConnectVoiceAudio = (session: SessionRef, signal: AbortSignal) => Promise<VoiceAudioTransport>;
