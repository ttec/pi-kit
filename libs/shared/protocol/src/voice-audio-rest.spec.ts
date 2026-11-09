import { expect, it } from 'vitest';
import { z } from 'zod';
import { VoiceAudioPairRequestSchema } from './voice-audio-rest';

it.each([
  ['ws://127.0.0.1:0/control', false],
  ['ws://127.0.0.1:1/control', true],
  ['ws://127.0.0.1:65535/control', true],
  ['ws://127.0.0.1:65536/control', false],
  ['ws://127.0.0.1:01/control', false],
  ['ws://[::1]:443/control', false],
  ['wss://127.0.0.1:443/control', false],
  ['ws://127.0.0.1:1/audio', false],
  ['ws://127.0.0.1:1/control?x=1', false],
  ['ws://127.0.0.1:1/control#x', false],
  ['ws://user@127.0.0.1:1/control', false],
] as const)('matches the projected pair endpoint for %s', (endpoint, expected) => {
  const schema = VoiceAudioPairRequestSchema.shape.endpoint;
  const { pattern } = z.toJSONSchema(schema, { io: 'input' });
  expect(typeof pattern).toBe('string');
  expect(new RegExp(String(pattern)).test(endpoint)).toBe(expected);
  expect(schema.safeParse(endpoint).success).toBe(expected);
});
