import { CHAT_HISTORY_LIMITS, redact, type RedactionPattern } from '@pi-kit/protocol';
import { describe, expect, it } from 'vitest';
import { HistoryBudget } from './history-budget';
import { storedToolChunk } from './stored-tool-text';

const extra = (kind: string, pattern: RegExp): RedactionPattern => ({ kind, pattern });
const chunk = (
  text: string,
  offset = 0,
  patterns: RedactionPattern[] = [],
  maximum = CHAT_HISTORY_LIMITS.toolTextBytes,
) => storedToolChunk(text, offset, patterns, new HistoryBudget(), maximum);

describe('stored tool text', () => {
  it('uses original Unicode codepoints and exported UTF-8 bytes', () => {
    const text = '😀'.repeat(8193);
    expect(chunk(text)).toEqual({ text: '😀'.repeat(8192), nextOffset: 8192, complete: false });
    expect(chunk(text, 8192)).toEqual({ text: '😀', nextOffset: 8193, complete: true });
    expect(chunk('')).toEqual({ text: '', nextOffset: 0, complete: true });
  });

  it('redacts a full secret straddling the boundary and an offset inside it', () => {
    const secret = `sk-${'A'.repeat(40)}`;
    const text = `${'x'.repeat(32760)} ${secret} tail`;
    const first = chunk(text);
    expect(first).toEqual({ text: `${'x'.repeat(32760)} `, nextOffset: 32761, complete: false });
    expect(chunk(text, first.nextOffset)).toEqual({
      text: `${redact(secret)} tail`,
      nextOffset: text.length,
      complete: true,
    });
    expect(chunk(text, 32770)).toEqual({ text: `${redact(secret)} tail`, nextOffset: text.length, complete: true });
  });

  it('composes later matches inside and across earlier masks without losing their source span', () => {
    const patterns = [extra('first', /secret/g), extra('second', /first/g), extra('third', /\] suffix/g)];
    const text = '😀 secret suffix end';
    expect(chunk(text, 4, patterns)).toEqual({ text: redact(text, patterns).slice(3), nextOffset: 19, complete: true });
    let offset = 0;
    let output = '';
    do {
      const page = chunk(text, offset, patterns, 100);
      output += page.text;
      offset = page.nextOffset;
      if (page.complete) break;
    } while (offset < 100);
    expect(output).toBe(redact(text, patterns));
  });

  it('keeps zero-width insertions with an adjacent source character, including the end', () => {
    const patterns = [extra('insertion', /(?=x)|(?<=z)$/g)];
    const text = 'axz';
    const first = chunk(text, 0, patterns, 20);
    expect(first).toEqual({ text: 'a', nextOffset: 1, complete: false });
    const rest = chunk(text, 1, patterns, 100);
    expect(first.text + rest.text).toBe(redact(text, patterns));
    expect(rest).toMatchObject({ nextOffset: 3, complete: true });
  });

  it('never substitutes original bytes for a mask which cannot fit', () => {
    expect(() => chunk('secret', 0, [extra('a mask larger than the chunk', /secret/g)], 4)).toThrowError(
      expect.objectContaining({ code: 'HISTORY_LIMIT_EXCEEDED' }),
    );
  });

  it('merges surrogate-splitting native regex matches into one original codepoint', () => {
    const patterns = [extra('unit', /./g)];
    expect(chunk('😀x', 0, patterns, 30)).toEqual({
      text: '[redacted unit][redacted unit]',
      nextOffset: 1,
      complete: false,
    });
    expect(chunk('😀x', 1, patterns, 30)).toEqual({ text: '[redacted unit]', nextOffset: 2, complete: true });
    expect(() => chunk('😀x', 0, [extra('half', /\ud83d/g)])).toThrowError(
      expect.objectContaining({ code: 'HISTORY_CORRUPT' }),
    );
  });

  it('fails closed on exhausted work and intermediate span expansion', () => {
    expect(() => storedToolChunk('text', 0, [], new HistoryBudget(0))).toThrowError(
      expect.objectContaining({ code: 'HISTORY_LIMIT_EXCEEDED' }),
    );
    expect(() => chunk('x'.repeat(100001), 0, [extra('unit', /x/g)])).toThrowError(
      expect.objectContaining({ code: 'HISTORY_LIMIT_EXCEEDED' }),
    );
    expect(() => chunk('x'.repeat(CHAT_HISTORY_LIMITS.scanTextBytes + 1))).toThrowError(
      expect.objectContaining({ code: 'HISTORY_LIMIT_EXCEEDED' }),
    );
  });

  it('matches the shared sequential policy across multiple pages and overlapping replacement fragments', () => {
    const cases: [string, RedactionPattern[]][] = [
      ['😀 secret secret end', [extra('first', /secret/g), extra('fragment', /redacted/g)]],
      [
        'prefix secret middle secret suffix',
        [extra('first', /secret/g), extra('crossing', /first\] middle \[redacted/g)],
      ],
      ['abcxyz', [extra('position', /(?=x)|(?<=z)$/g), extra('fragment', /position/g)]],
      ['😀abc😀def', [extra('unit', /./g), extra('fragment', /unit\]\[redacted/g)]],
    ];
    for (const [body, patterns] of cases) {
      const original = '\n'.repeat(1100) + body;
      let offset = 0;
      let actual = '';
      for (let pages = 0; pages < 100; pages++) {
        const page = chunk(original, offset, patterns, 1024);
        actual += page.text;
        expect(page.nextOffset).toBeGreaterThan(offset);
        offset = page.nextOffset;
        if (page.complete) break;
      }
      expect(actual).toBe(redact(original, patterns));
      expect(offset).toBe([...original].length);
    }
  });
});
