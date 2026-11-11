export const realtimeProfileId = 'openai-realtime';
export const realtimeProvider = 'openai';
export const realtimeModels = ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'] as const;
export const realtimeTranscriptionModels = ['gpt-transcribe', 'gpt-live-transcribe', 'gpt-realtime-whisper'] as const;
export const realtimeNoiseReduction = ['off', 'near_field', 'far_field'] as const;
export const realtimeTurnDetection = ['semantic_vad', 'server_vad'] as const;
export const realtimeSemanticEagerness = ['auto', 'low', 'medium', 'high'] as const;
export const realtimeMaxOutputTokens = 4096;
export const realtimeDefaultServerVad = {
  serverVadThreshold: 0.5,
  serverVadPrefixPaddingMs: 300,
  serverVadSilenceDurationMs: 500,
  serverVadIdleTimeoutMs: null,
} as const;

// Built-in voices documented for OpenAI Realtime. The list is shared across languages.
export const realtimeVoices = [
  'marin',
  'cedar',
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'sage',
  'shimmer',
  'verse',
] as const;
