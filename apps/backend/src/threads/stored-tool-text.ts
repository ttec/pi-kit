import { BUILTIN_PATTERNS, CHAT_HISTORY_LIMITS, maskFor, type RedactionPattern } from '@pi-kit/protocol';
import type { HistoryBudget } from './history-budget';
import { HistoryError } from './history-errors';

// A private working-memory guard, separate from the C-H entry and wire limits.
const maximumSpans = 100_000;

interface Span {
  text: string;
  /** Original UTF-16 interval; only the final chunk offsets use Unicode codepoints. */
  start: number;
  end: number;
  masked: boolean;
}

function append(spans: Span[], span: Span): void {
  if (!span.text) return;
  const previous = spans.at(-1);
  if (previous && previous.end > span.start) {
    // A later pattern may replace just part of an earlier mask. Its surviving fragments
    // and replacement remain one indivisible unit covering the original secret.
    previous.text += span.text;
    previous.end = Math.max(previous.end, span.end);
    previous.masked = true;
  } else {
    if (spans.length >= maximumSpans) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
    spans.push(span);
  }
}

function replaceSpans(spans: Span[], rule: RedactionPattern, budget: HistoryBudget): Span[] {
  const text = spans.map((span) => span.text).join('');
  budget.check(0, Buffer.byteLength(text));
  if (rule.hints && !rule.hints.some((hint) => text.includes(hint))) return spans;
  const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
  const output: Span[] = [];
  let index = 0;
  let within = 0;
  let position = 0;
  let bytes = 0;
  const emit = (span: Span) => {
    bytes += Buffer.byteLength(span.text);
    budget.check(0, bytes);
    append(output, span);
  };
  const consume = (end: number, copy: boolean): { start: number; end: number } => {
    const current = spans[index];
    let start = current ? (current.masked ? current.start : current.start + within) : (spans.at(-1)?.end ?? 0);
    let last = current?.masked ? current.end : start;
    let first = true;
    while (position < end) {
      budget.check();
      const span = spans[index];
      const take = Math.min(end - position, span.text.length - within);
      const part = {
        text: span.text.slice(within, within + take),
        start: span.masked ? span.start : span.start + within,
        end: span.masked ? span.end : span.start + within + take,
        masked: span.masked,
      };
      if (first) start = part.start;
      first = false;
      last = part.end;
      if (copy) emit(part);
      position += take;
      within += take;
      if (within === span.text.length) {
        index++;
        within = 0;
      }
    }
    return { start, end: last };
  };
  // exec streams matches instead of allocating a match object for every character.
  // Native regex evaluation itself is synchronous; checks bound work between matches.
  for (;;) {
    budget.check();
    const match = pattern.exec(text);
    budget.check();
    if (!match) break;
    consume(match.index, true);
    const origin = consume(match.index + match[0].length, false);
    emit({ ...origin, text: maskFor(rule.kind, match[0], rule.noTail), masked: true });
    if (!pattern.global) break;
    if (!match[0].length) {
      const point = text.codePointAt(pattern.lastIndex);
      pattern.lastIndex +=
        (pattern.unicode || pattern.flags.includes('v')) && point !== undefined && point > 0xffff ? 2 : 1;
    }
  }
  consume(text.length, true);
  return output;
}

function codepoints(text: string, budget: HistoryBudget): number {
  let count = 0;
  for (const _point of text) {
    if ((count++ & 4095) === 0) budget.check();
  }
  return count;
}

function completeSpans(text: string, patterns: readonly RedactionPattern[], budget: HistoryBudget): Span[] {
  budget.check(0, Buffer.byteLength(text));
  let spans: Span[] = text ? [{ text, start: 0, end: text.length, masked: false }] : [];
  for (const rule of [...BUILTIN_PATTERNS, ...patterns]) spans = replaceSpans(spans, rule, budget);
  const normalized: Span[] = [];
  for (const span of spans) {
    budget.check();
    const lowSurrogateAt = (index: number) => {
      const unit = text.charCodeAt(index);
      return unit >= 0xdc00 && unit <= 0xdfff && index > 0 && /[\ud800-\udbff]/.test(text[index - 1]);
    };
    const start = lowSurrogateAt(span.start) ? span.start - 1 : span.start;
    const end = lowSurrogateAt(span.end) ? span.end + 1 : span.end;
    append(normalized, { ...span, start, end, masked: span.masked || start !== span.start || end !== span.end });
  }
  // A non-u custom expression may mask only half a surrogate pair. Never export the
  // resulting malformed Unicode, even if its invalid part is beyond this page.
  if (/[\uD800-\uDFFF]/u.test(normalized.map((span) => span.text).join(''))) throw new HistoryError('HISTORY_CORRUPT');
  budget.check();
  return normalized;
}

interface Unit {
  text: string;
  start: number;
  end: number;
}

function* sourceUnits(original: string, spans: Span[], budget: HistoryBudget): Generator<Unit> {
  let offset = 0;
  for (const span of spans) {
    budget.check();
    if (span.masked) {
      const end = offset + codepoints(original.slice(span.start, span.end), budget);
      yield { text: span.text, start: offset, end };
      offset = end;
    } else {
      for (const point of span.text) {
        if ((offset & 4095) === 0) budget.check();
        yield { text: point, start: offset, end: ++offset };
      }
    }
  }
}

/** Attach zero-width masks to the following character, or the preceding one at EOF. */
function* chunkUnits(original: string, spans: Span[], budget: HistoryBudget): Generator<Unit> {
  let pending: Unit | undefined;
  let insertions = '';
  for (const unit of sourceUnits(original, spans, budget)) {
    if (unit.start === unit.end) {
      insertions += unit.text;
    } else {
      if (pending) yield pending;
      pending = { ...unit, text: insertions + unit.text };
      insertions = '';
    }
  }
  if (pending) yield { ...pending, text: pending.text + insertions };
}

/** Apply the full sequential policy before choosing any byte-bounded original-offset chunk. */
export function storedToolChunk(
  original: string,
  offset: number,
  patterns: readonly RedactionPattern[],
  budget: HistoryBudget,
  maximum: number = CHAT_HISTORY_LIMITS.toolTextBytes,
): { text: string; nextOffset: number; complete: boolean } {
  const spans = completeSpans(original, patterns, budget);
  const parts: string[] = [];
  let bytes = 0;
  let nextOffset = offset;
  let total = 0;
  for (const unit of chunkUnits(original, spans, budget)) {
    total = unit.end;
    if (unit.end <= offset) continue;
    const size = Buffer.byteLength(unit.text);
    if (bytes + size > maximum) {
      if (nextOffset === offset) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
      budget.check();
      return { text: parts.join(''), nextOffset, complete: false };
    }
    parts.push(unit.text);
    bytes += size;
    nextOffset = unit.end;
  }
  if (offset > total) throw new HistoryError('HISTORY_CHANGED');
  budget.check();
  return { text: parts.join(''), nextOffset, complete: true };
}
