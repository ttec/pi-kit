import type {
  ChatRef,
  HistoryPage,
  SessionRef,
  SessionStatusView,
  VoiceChatRef,
  VoiceCaptionHistory,
  VoiceEndSessionParamsSchema,
  VoiceEndSessionReplySchema,
  VoiceHostSessionEvent,
  VoicePluginPolicyInput,
  VoiceStartSessionParamsSchema,
  VoiceStartSessionReplySchema,
  VoiceSubmitTextParamsSchema,
  VoiceSubmitTextReplySchema,
  VoiceSurfaceCapturePort,
} from '@pi-kit/protocol';
import type { z } from 'zod';
import type { BrowserVoiceAudio, BrowserVoiceAudioState } from './audio/voice-audio-adapter';
import type { LiveTranscriptUpdate } from './live-voice-transcript';

type Start = Omit<z.infer<typeof VoiceStartSessionParamsSchema>, 'surfaceId'>;
type End = z.infer<typeof VoiceEndSessionParamsSchema>;
type Text = z.infer<typeof VoiceSubmitTextParamsSchema>;

export type VoiceConversationObservation =
  | VoiceHostSessionEvent
  | {
      type: 'captionUpdated';
      session: SessionRef;
      seq: number;
      payload: LiveTranscriptUpdate & { stored?: { messageId: string; historySeq: number } };
    }
  | { type: 'activity'; session: SessionRef; activity: 'speech' | 'assistantOutput' }
  | { type: 'historyChanged'; session: SessionRef; transcriptAdded: boolean };

/** T34 binds these operations to an authenticated surface via the generated C-L REST operations.
 * The adapter owns the surface handle, call envelopes and transport validation.
 */
export abstract class VoiceConversationControl {
  abstract start(params: Start, signal: AbortSignal): Promise<z.infer<typeof VoiceStartSessionReplySchema>>;
  abstract status(ref: VoiceChatRef, signal: AbortSignal): Promise<SessionStatusView | undefined>;
  abstract end(
    session: SessionRef,
    params: End,
    signal: AbortSignal,
  ): Promise<z.infer<typeof VoiceEndSessionReplySchema>>;
  abstract heartbeat(session: SessionRef, seq: number, signal: AbortSignal): Promise<SessionStatusView | undefined>;
  abstract submit(
    session: SessionRef,
    params: Text,
    signal: AbortSignal,
  ): Promise<z.infer<typeof VoiceSubmitTextReplySchema>>;
  /** Optional live evidence needs a real session-scoped source at composition. */
  abstract observe(
    session: SessionRef,
    receive: (event: VoiceConversationObservation) => void,
    baseline?: HistoryPage,
  ): () => void;
}

export interface SavedVoiceConversation {
  history: HistoryPage;
  captionPresentation?: VoiceCaptionHistory['items'];
  target?: Extract<ChatRef, { type: 'work' }>;
  policy?: VoicePluginPolicyInput;
}

export interface VoiceHistoryContinuation {
  cursor?: string;
  before?: string;
}

export abstract class VoiceConversationHistory {
  /** The authorized C-H page and saved metadata for this exact ref. Does not admit a live session. */
  abstract read(
    ref: VoiceChatRef,
    signal: AbortSignal,
    older?: VoiceHistoryContinuation,
  ): Promise<SavedVoiceConversation>;
}

export abstract class VoiceConversationAudio {
  /** T34 constructs BrowserVoiceAudio with this exact loan port and a real authenticated connection. */
  abstract create(
    capture: VoiceSurfaceCapturePort,
    state: (state: BrowserVoiceAudioState) => void,
  ): Pick<BrowserVoiceAudio, 'start' | 'close' | 'flushCapture' | 'reconnect' | 'setMicMuted' | 'setPlaybackMuted'> &
    Partial<Pick<BrowserVoiceAudio, 'playCue' | 'takeEndCue'>>;
}
