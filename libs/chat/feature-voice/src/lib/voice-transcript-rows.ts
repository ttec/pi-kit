import type { LiveTranscript, LiveTranscriptUpdate, LiveVoiceTranscript } from '@pi-kit/chat/data';
import type { HistoryItem, VoiceCaptionHistory } from '@pi-kit/protocol';

export interface VoiceTranscriptRow {
  readonly key: string;
  readonly item: HistoryItem;
  readonly traceIds?: readonly { messageId?: string; sessionId?: string; utteranceId?: string }[];
}

interface Block {
  readonly key: string;
  readonly sessionId: string;
}

interface Fragment {
  readonly blockOrder: number;
  readonly fragmentOrder: number;
  readonly role: LiveTranscriptUpdate['role'];
  readonly text: string;
  readonly id?: string;
  readonly utteranceId?: string;
}

export function voiceTranscriptRows(
  items: readonly HistoryItem[],
  live?: LiveTranscript,
  scope?: Pick<LiveVoiceTranscript, 'session' | 'retired'>,
  presentation: VoiceCaptionHistory['items'] = [],
  includeTraceIds = false,
): readonly VoiceTranscriptRow[] {
  if (!live?.size && !presentation.length) return items.map((item) => ({ key: `history:${item.id}`, item }));

  const byId = new Map(items.map((item) => [item.id, item]));
  const messageBlocks = new Map<string, Block>();
  const fragmentsBySession = new Map<string, Map<string, Fragment>>();
  const addFragment = (
    sessionId: string,
    role: Fragment['role'],
    blockOrder: number,
    fragmentOrder: number,
    text: string,
    id?: string,
    utteranceId?: string,
  ) => {
    const key = `${blockOrder}:${fragmentOrder}:${role}`;
    let fragments = fragmentsBySession.get(sessionId);
    if (!fragments) {
      fragments = new Map();
      fragmentsBySession.set(sessionId, fragments);
    }
    fragments.set(key, {
      blockOrder,
      fragmentOrder,
      role,
      text: text.trim(),
      id: id ?? fragments.get(key)?.id,
      utteranceId,
    });
  };
  for (const { messageId, sessionId, blockOrder, fragmentOrder } of presentation) {
    const item = byId.get(messageId);
    if (item?.type === 'message' && item.role !== 'system')
      addFragment(sessionId, item.role, blockOrder, fragmentOrder, item.text, item.id);
  }
  for (const { caption, stored } of live?.values() ?? []) {
    if (!caption) continue;
    const item = stored && byId.get(stored.messageId);
    const saved = item?.type === 'message' && item.role === caption.role ? item : undefined;
    if (scope?.retired && !saved) continue;
    const text = saved && stored && stored.revision >= caption.revision ? saved.text : caption.text;
    addFragment(
      scope?.session.sessionId ?? '',
      caption.role,
      caption.blockOrder,
      caption.fragmentOrder,
      text,
      saved?.id,
      caption.utteranceId,
    );
  }

  const sessionRows = new Map<string, VoiceTranscriptRow[]>();
  for (const [sessionId, fragments] of fragmentsBySession) {
    const ordered = [...fragments.values()].sort((a, b) => a.fragmentOrder - b.fragmentOrder);
    const usedKeys = new Set<string>();
    const group: VoiceTranscriptRow[] = [];
    let block:
      | (Block & {
          role: Fragment['role'];
          blockOrder: number;
          text: string[];
          traceIds: NonNullable<VoiceTranscriptRow['traceIds']>[number][];
        })
      | undefined;
    const addRow = () => {
      if (!block) return;
      const { key, role, text, traceIds } = block;
      group.push({
        key,
        item: { id: key, sourceEntryId: key, type: 'message', role, text: text.join(' ') },
        ...(includeTraceIds ? { traceIds } : {}),
      });
    };
    for (const fragment of ordered) {
      if (!fragment.text) continue;
      if (!block || block.role !== fragment.role || block.blockOrder !== fragment.blockOrder) {
        addRow();
        const hint = `caption:${sessionId}:${fragment.blockOrder}:${fragment.role}`;
        const key = usedKeys.has(hint) ? `${hint}:${fragment.fragmentOrder}` : hint;
        usedKeys.add(hint);
        block = { key, sessionId, role: fragment.role, blockOrder: fragment.blockOrder, text: [], traceIds: [] };
      }
      block.text.push(fragment.text);
      if (includeTraceIds)
        block.traceIds.push({ messageId: fragment.id, sessionId, utteranceId: fragment.utteranceId });
      if (fragment.id) messageBlocks.set(fragment.id, block);
    }
    addRow();
    sessionRows.set(sessionId, group);
  }

  // Use existing speech rows as slots within each session, even if finals were stored out of order.
  const usedSlots = new Set<string>();
  const nextRows = new Map<string, number>();
  const rows: VoiceTranscriptRow[] = [];
  for (const item of items) {
    const block = messageBlocks.get(item.id);
    if (!block) {
      rows.push({ key: `history:${item.id}`, item });
    } else if (!usedSlots.has(block.key)) {
      usedSlots.add(block.key);
      const next = nextRows.get(block.sessionId) ?? 0;
      const row = sessionRows.get(block.sessionId)?.[next];
      nextRows.set(block.sessionId, next + 1);
      if (row) rows.push(row);
    }
  }
  for (const [sessionId, group] of sessionRows) rows.push(...group.slice(nextRows.get(sessionId) ?? 0));
  return rows;
}
