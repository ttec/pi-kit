import { z } from 'zod';
import { utf8Length } from './voice-contract-core';

export const VOICE_JSON_MAX_DEPTH = 64;

type JsonVisit = { value: unknown; depth: number } | { leave: object };

/** Bound JSON before passing it to recursive schemas, including structured-clone messages and opaque state. */
function isBoundedVoiceJson(input: unknown, maxBytes: number): boolean {
  const visits: JsonVisit[] = [{ value: input, depth: 0 }];
  const ancestors = new Set<object>();
  let remaining = maxBytes;
  for (let visit = visits.pop(); visit; visit = visits.pop()) {
    if ('leave' in visit) {
      ancestors.delete(visit.leave);
      continue;
    }
    const { value, depth } = visit;
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      typeof value === 'string'
    ) {
      if (typeof value === 'string' && value.length > remaining) return false;
      remaining -= utf8Length(JSON.stringify(value));
      if (remaining < 0) return false;
      continue;
    }
    if (typeof value !== 'object' || depth >= VOICE_JSON_MAX_DEPTH || ancestors.has(value)) return false;
    const isArray = Array.isArray(value);
    const prototype: unknown = Object.getPrototypeOf(value);
    if ((!isArray && prototype !== Object.prototype && prototype !== null) || Object.hasOwn(value, '__proto__')) {
      return false;
    }
    const keys = Object.keys(value);
    if (isArray && keys.length !== value.length) return false;
    // Brackets or braces, commas and object colons. Each pending value needs at least one byte.
    remaining -= 2 + Math.max(0, keys.length - 1) + (isArray ? 0 : keys.length);
    if (keys.length > remaining) return false;
    ancestors.add(value);
    visits.push({ leave: value });
    for (const [index, key] of keys.entries()) {
      if (isArray && key !== String(index)) return false;
      if (!isArray) {
        if (key.length > remaining) return false;
        remaining -= utf8Length(JSON.stringify(key));
        if (remaining < 0) return false;
      }
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !Object.hasOwn(property, 'value')) return false;
      visits.push({ value: property.value, depth: depth + 1 });
    }
  }
  return true;
}

export function boundedVoiceJson<Schema extends z.ZodType>(schema: Schema, maxBytes: number) {
  // Zod projects a preprocess pipeline using the wrapped schema's input shape.
  return z.preprocess((value, ctx) => {
    try {
      if (isBoundedVoiceJson(value, maxBytes)) return value;
    } catch {
      // Reflection can throw for invalid JavaScript objects.
    }
    ctx.addIssue({ code: 'custom', message: 'Use bounded, acyclic JSON without __proto__ properties.' });
    return z.NEVER;
  }, schema);
}

// Match the exact reserved key in both JavaScript and Python regex engines.
export const VOICE_JSON_KEY_PATTERN = /^(?!__proto__(?![\s\S]))/;
export const voiceJsonValueSchema: z.ZodType<z.core.util.JSONType> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(voiceJsonValueSchema),
    z.record(z.string().regex(VOICE_JSON_KEY_PATTERN), voiceJsonValueSchema),
  ]),
);
export const voiceJsonObjectSchema = z.record(z.string().regex(VOICE_JSON_KEY_PATTERN), voiceJsonValueSchema);
