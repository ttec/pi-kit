import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { VOICE_CONTRACTS } from './voice-contracts';
import { VOICE_CONTRACT_FIXTURES } from './voice-contract-fixtures';

const schemas = new Map<string, z.ZodType>(VOICE_CONTRACTS.flatMap((contract) => Object.entries(contract.schemas)));

describe('published voice conformance vectors', () => {
  for (const fixture of VOICE_CONTRACT_FIXTURES) {
    it(fixture.name, () => {
      const schema = schemas.get(fixture.schema);
      expect(schema, 'The fixture must reference a published schema.').toBeDefined();
      // A JSON round trip ensures Python receives exactly the same absent/optional fields as TypeScript.
      const result = schema!.safeParse(JSON.parse(JSON.stringify(fixture.input)));
      if (fixture.valid) {
        expect(result.success).toBe(true);
        if (result.success) expect(result.data).toEqual(JSON.parse(JSON.stringify(fixture.expected)));
      } else expect(result.success).toBe(false);
    });
  }

  it('exports every registered boundary for both input and output without an unrepresentable escape hatch', () => {
    for (const [name, schema] of schemas) {
      expect(schema.meta()?.id, name).toBe(name);
      for (const io of ['input', 'output'] as const) {
        const json = z.toJSONSchema(schema, { target: 'draft-2020-12', io, unrepresentable: 'throw' });
        expect(json.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
        expect(JSON.stringify(json)).not.toContain('"additionalProperties":true');
      }
    }
  });
});
