import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import type { HistoryItem, RedactionPattern } from '@pi-kit/protocol';

export type HistoryWorkerPattern = Omit<RedactionPattern, 'pattern'> & { source: string; flags: string };

export interface HistoryProcessingJobs {
  projectPresentation: {
    input: { items: readonly HistoryItem[]; patterns: readonly HistoryWorkerPattern[] };
    output: HistoryItem[];
  };
  projectVisible: {
    input: { entries: readonly PiSessionEntry[]; patterns: readonly HistoryWorkerPattern[] };
    output: HistoryItem[];
  };
  storedToolChunk: {
    input: { original: string; offset: number; patterns: readonly HistoryWorkerPattern[] };
    output: { text: string; nextOffset: number; complete: boolean };
  };
}

export type HistoryJob = keyof HistoryProcessingJobs;

export function encodeHistoryPatterns(patterns: readonly RedactionPattern[]): HistoryWorkerPattern[] {
  return patterns.map(({ pattern, ...rule }) => ({ ...rule, source: pattern.source, flags: pattern.flags }));
}

export function decodeHistoryPatterns(patterns: readonly HistoryWorkerPattern[]): RedactionPattern[] {
  return patterns.map(({ source, flags, ...rule }) => ({ ...rule, pattern: new RegExp(source, flags) }));
}
