import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { VoiceStartSessionReplySchema } from '@pi-kit/protocol';
import { createZodConverter } from './converter';

describe('directional secret metadata', () => {
  it.each([
    ['input', 'output'],
    ['output', 'input'],
  ] as const)('keeps a response handle readable when traversing %s then %s', (first, second) => {
    const converter = createZodConverter();
    const token = z.string().meta({ id: 'SharedSecretHandle', secret: true });
    const schema = z.strictObject({ token });
    converter(schema, { schemaType: first });
    const converted = converter(schema, { schemaType: second });
    expect(converted?.components?.['SharedSecretHandle']).toMatchObject({ 'x-secret': true });
    expect(converted?.components?.['SharedSecretHandle']).not.toHaveProperty('writeOnly');
  });
  it('retains writeOnly for request-only secrets and required C-L response challenge tokens', () => {
    const converter = createZodConverter();
    const input = converter(z.strictObject({ token: z.string().meta({ secret: true }) }), { schemaType: 'input' });
    expect(input?.schema).toMatchObject({ properties: { token: { writeOnly: true, 'x-secret': true } } });
    const output = converter(VoiceStartSessionReplySchema, { schemaType: 'output' });
    expect(output?.components?.['VoiceTakeoverChallengeToken']).toMatchObject({ 'x-secret': true });
    expect(output?.components?.['VoiceTakeoverChallengeToken']).not.toHaveProperty('writeOnly');
  });
});
