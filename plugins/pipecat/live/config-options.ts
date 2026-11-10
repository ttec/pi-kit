export const liveProfileId = 'gpt-live';
export const liveModel = 'gpt-live-1';
export const liveProvider = 'openai';
export const liveBackendModels = ['gpt-6-luna', 'gpt-4.1-mini', 'gpt-4.1'] as const;

// OpenAI's GPT-Live voice options table, plus the documented default Marin.
// https://developers.openai.com/api/docs/guides/live-conversations#voice-options
export const liveVoicesByLanguage = {
  en: ['marin', 'quartz', 'ripple', 'vesper', 'willow', 'stone', 'gleam', 'meridian', 'beacon', 'delta', 'cinder'],
  de: ['nuri', 'juni', 'flitz'],
  pt: ['bossa', 'tempo'],
  fr: ['brise', 'sillage'],
  hi: ['nira'],
  ja: ['harema', 'shida'],
  ko: ['noeul'],
} as const;

export type LiveLanguage = keyof typeof liveVoicesByLanguage;
export const liveLanguages = Object.keys(liveVoicesByLanguage) as LiveLanguage[];
