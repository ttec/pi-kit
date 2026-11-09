import type { VoiceContextFreeError } from '@pi-kit/protocol';

const messages = {
  ACCESS_DENIED: 'You do not have access to this chat history.',
  HISTORY_CHANGED: 'The selected chat history changed. Start a new history request.',
  HISTORY_CORRUPT: 'The selected conversation history is corrupt.',
  HISTORY_LIMIT_EXCEEDED: 'The history scan or reply exceeds its limit.',
  TOOL_OUTPUT_NOT_AVAILABLE: 'The stored tool output is unavailable in the selected branch.',
  INVALID_ARGUMENT: 'The history parameters are invalid.',
  INVALID_RANGE: 'The history range does not identify an ordered span in the selected chat.',
  INVALID_CURSOR: 'The history cursor is invalid.',
  CURSOR_EXPIRED: 'The history cursor has expired. Start a new history request.',
  CURSOR_MISMATCH: 'The history cursor belongs to a different request.',
  NOT_FOUND: 'The selected chat was not found.',
  STORAGE_FAILED: 'The selected history could not be read from storage.',
  WRONG_CHAT_TYPE: 'This operation is unavailable for this chat type.',
} satisfies Partial<Record<VoiceContextFreeError['code'], string>>;

export class HistoryError extends Error {
  readonly recovery: 'none' | 'restartHistory';

  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.recovery = code === 'HISTORY_CHANGED' || code === 'CURSOR_EXPIRED' ? 'restartHistory' : 'none';
  }
}
