import { type PiSessionEntry, sessionToMessages } from '@pi-kit/pi-adapter';
import {
  type HistoryItem,
  type RedactionPattern,
  redactText,
  VoiceDateTimeOutputSchema,
  VoiceDateTimeSchema,
} from '@pi-kit/protocol';

export interface SelectedBranch {
  entries: readonly PiSessionEntry[];
  leafId: string | null;
}

export class HistoryCorruptError extends Error {
  readonly code = 'HISTORY_CORRUPT';

  constructor() {
    super('The selected conversation history is corrupt.');
  }
}

/** Select the root-to-leaf path without resolving abandoned branches into conversation turns. */
export function selectBranch(source: SelectedBranch): SelectedBranch {
  const byId = new Map<string, PiSessionEntry>();
  for (const entry of source.entries) {
    if (typeof entry.id !== 'string' || !entry.id || byId.has(entry.id)) throw new HistoryCorruptError();
    byId.set(entry.id, entry);
  }

  const entries: PiSessionEntry[] = [];
  const visited = new Set<string>();
  let id = source.leafId;
  while (id !== null) {
    const entry = byId.get(id);
    if (!entry || visited.has(id)) throw new HistoryCorruptError();
    if (entry.parentId !== null && typeof entry.parentId !== 'string') throw new HistoryCorruptError();
    entries.push(entry);
    visited.add(id);
    id = entry.parentId;
  }
  return { entries: entries.reverse(), leafId: source.leafId };
}

interface StoredBlock {
  type?: string;
  text?: string;
}

function timestampOf(entry: PiSessionEntry, messageTimestamp: unknown): string | undefined {
  if (entry.timestamp) {
    const recorded = VoiceDateTimeSchema.safeParse(entry.timestamp);
    if (recorded.success) return recorded.data;
  }
  if (typeof messageTimestamp !== 'number') return undefined;
  const date = new Date(messageTimestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return VoiceDateTimeOutputSchema.safeParse(date.toISOString()).data;
}

const mediaTypes = new Set(['image', 'audio', 'video', 'file', 'document', 'binary']);

/** Model-bound visible history. The supplied patterns apply regardless of screen redaction settings. */
export function projectVisibleHistory(
  branch: readonly PiSessionEntry[],
  patterns: readonly RedactionPattern[],
): HistoryItem[] {
  const history: HistoryItem[] = [];
  sessionToMessages(branch, {
    onEntryMessages: (entry, messages) => {
      const custom = entry.type === 'custom_message';
      const stored = entry['message'] as { content?: unknown; timestamp?: number; role?: string } | undefined;
      if (!custom && stored?.role !== 'user' && stored?.role !== 'assistant') return;
      const content = custom ? entry['content'] : stored?.content;
      const blocks = Array.isArray(content) ? (content as StoredBlock[]) : [];
      const hasMedia = blocks.some((block) => block && mediaTypes.has(block.type ?? ''));
      const timestamp = timestampOf(entry, stored?.timestamp);
      const identity = { sourceEntryId: entry.id, ...(timestamp ? { timestamp } : {}) };
      const first = history.length;

      for (const message of messages) {
        if (message.role !== 'user' && message.role !== 'assistant') continue;
        let text =
          typeof message.content === 'string'
            ? message.content
            : (message.content?.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n') ?? '');
        if (custom && Array.isArray(content)) {
          text = blocks.flatMap((block) => (block?.type === 'text' ? [block.text ?? ''] : [])).join('');
        }
        if (!text && custom && !hasMedia) continue;
        const details = entry['details'] as { agentId?: unknown; name?: unknown } | undefined;
        const agent =
          message.subagentRunId && typeof details?.agentId === 'string'
            ? {
                id: details.agentId,
                ...(typeof details.name === 'string' && details.name
                  ? { name: redactText(details.name, patterns).text }
                  : {}),
              }
            : undefined;
        history.push({
          ...identity,
          id: message.id,
          role: message.role,
          type: custom ? (entry['customType'] === 'pikit.agent-report' ? 'agent_report' : 'visible_note') : 'message',
          text: redactText(text, patterns).text,
          ...(hasMedia && first === history.length ? { hasNonText: true } : {}),
          ...(agent ? { agent } : {}),
        });
      }

      // The UI adapter emits no assistant text message for media it does not render.
      if (hasMedia && first === history.length && stored?.role === 'assistant') {
        history.push({ ...identity, id: entry.id, type: 'message', role: 'assistant', text: '', hasNonText: true });
      }
    },
  });
  return history;
}
