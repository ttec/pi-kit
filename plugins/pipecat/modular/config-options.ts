export const modularProvider = 'openai';

// V1 exposes the provider/model combinations the modular adapter can construct.
export const modularModels = {
  stt: ['gpt-transcribe'],
  llm: ['gpt-6-luna', 'gpt-4.1-mini', 'gpt-4.1'],
  tts: ['gpt-4o-mini-tts', 'tts-1'],
} as const;

// These voices are supported by both listed TTS models.
export const modularVoices = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'] as const;
export const modularLanguages = ['en', 'de'] as const;
