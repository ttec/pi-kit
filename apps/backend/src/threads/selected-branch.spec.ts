import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import { describe, expect, it } from 'vitest';
import { RedactionService } from '../db/redaction.service';
import { projectVisibleHistory, selectBranch } from './selected-branch';

describe('selected branch', () => {
  const root = { type: 'message', id: 'root', parentId: null };
  const left = { type: 'message', id: 'left', parentId: 'root' };
  const right = { type: 'message', id: 'right', parentId: 'root' };
  const child = { type: 'message', id: 'child', parentId: 'left' };

  it('returns just the ancestors of the selected leaf in conversation order', () => {
    expect(selectBranch({ entries: [root, left, child, right], leafId: 'child' })).toEqual({
      entries: [root, left, child],
      leafId: 'child',
    });
    expect(selectBranch({ entries: [], leafId: null })).toEqual({ entries: [], leafId: null });
  });

  it.each([
    { entries: [root, left, right, { ...right }], leafId: 'left' },
    { entries: [root, { ...left, parentId: 'missing' }], leafId: 'left' },
    { entries: [root, { ...left, parentId: undefined }], leafId: 'left' },
    { entries: [{ ...root, parentId: 'left' }, left], leafId: 'left' },
    { entries: [root], leafId: 'missing' },
  ])('rejects corrupt branch data', (source) => {
    expect(() => selectBranch(source)).toThrow(expect.objectContaining({ code: 'HISTORY_CORRUPT' }));
  });
});

const message = (
  id: string,
  role: string,
  content: unknown,
  timestamp?: string,
  messageTimestamp?: number,
): PiSessionEntry => ({ type: 'message', id, timestamp, message: { role, content, timestamp: messageTimestamp } });
const block = (text: string): { type: string; text: string } => ({ type: 'text', text });
const image = { type: 'image', data: 'image-bytes' };
const call = { type: 'toolCall', id: 'call', name: 'shell', arguments: { command: 'private command' } };

describe('visible history', () => {
  it('uses visible prompt text and projected IDs, attribution and dates in branch order', () => {
    const entries = [
      {
        type: 'custom',
        id: 'chips',
        customType: 'pi-kit.skills',
        data: { text: 'typed', chips: [{ kind: 'skill', name: 'fixture' }] },
      },
      message('user', 'user', [block('expanded'), image], '2026-10-01T16:00:00+02:00', 0),
      message(
        'a:b',
        'assistant',
        [{ type: 'thinking', thinking: 'private' }, block('first'), call, block('second')],
        'invalid',
        42,
      ),
      {
        type: 'message',
        id: 'result',
        message: { role: 'toolResult', toolCallId: 'call', toolName: 'shell', content: [block('private result')] },
      },
      message('pending', 'assistant', [{ ...call, id: 'unanswered' }]),
      message('tool-only', 'assistant', [{ ...call, id: 'stored' }]),
      {
        type: 'message',
        id: 'stored-result',
        message: {
          role: 'toolResult',
          toolCallId: 'stored',
          toolName: 'shell',
          content: [block('private stored output')],
          isError: true,
          details: { truncation: { truncated: true } },
        },
      },
      message('reasoning-only', 'assistant', [{ type: 'thinking', thinking: 'private' }]),
      { type: 'custom_message', id: 'hidden', display: false, content: 'private' },
      { type: 'custom_message', id: 'note', display: true, content: 'note' },
      {
        type: 'custom_message',
        id: 'report',
        display: true,
        customType: 'pikit.agent-report',
        content: 'report',
        details: { agentId: 'agent', name: 'Agent', reportId: 'r1' },
      },
      message('media', 'user', [{ type: 'audio', data: 'audio-bytes' }]),
      message('assistant-media', 'assistant', [image]),
      { type: 'custom_message', id: 'media-note', display: true, content: [image] },
      message('system', 'system', 'private'),
      { type: 'compaction', id: 'compact', firstKeptEntryId: 'media', summary: 'private' },
    ];
    expect(projectVisibleHistory(entries, [])).toEqual([
      {
        id: 'user',
        sourceEntryId: 'user',
        type: 'message',
        role: 'user',
        text: 'typed',
        timestamp: '2026-10-01T14:00:00.000Z',
        hasNonText: true,
      },
      {
        id: 'a:b',
        sourceEntryId: 'a:b',
        type: 'message',
        role: 'assistant',
        text: 'first',
        timestamp: '1970-01-01T00:00:00.042Z',
        toolOutputs: [{ entryId: 'result', toolName: 'shell', isError: false, storedTruncated: false }],
      },
      {
        id: 'a:b:3',
        sourceEntryId: 'a:b',
        type: 'message',
        role: 'assistant',
        text: 'second',
        timestamp: '1970-01-01T00:00:00.042Z',
      },
      { id: 'pending', sourceEntryId: 'pending', type: 'message', role: 'assistant', text: '' },
      {
        id: 'tool-only',
        sourceEntryId: 'tool-only',
        type: 'message',
        role: 'assistant',
        text: '',
        toolOutputs: [{ entryId: 'stored-result', toolName: 'shell', isError: true, storedTruncated: true }],
      },
      { id: 'note', sourceEntryId: 'note', type: 'visible_note', role: 'user', text: 'note' },
      {
        id: 'report',
        sourceEntryId: 'report',
        type: 'agent_report',
        role: 'user',
        text: 'report',
        agent: { id: 'agent', name: 'Agent' },
      },
      { id: 'media', sourceEntryId: 'media', type: 'message', role: 'user', text: '', hasNonText: true },
      {
        id: 'assistant-media',
        sourceEntryId: 'assistant-media',
        type: 'message',
        role: 'assistant',
        text: '',
        hasNonText: true,
      },
      { id: 'media-note', sourceEntryId: 'media-note', type: 'visible_note', role: 'user', text: '', hasNonText: true },
    ]);
  });

  it('always redacts projected text and agent names, including short configured secrets', () => {
    const redaction = new RedactionService(
      {
        getSetting: () => ({ offFor: ['/project'], patterns: [{ name: 'fixture', regex: 'PIN-123' }] }),
      } as never,
      {} as never,
    );
    expect(redaction.enabledForCwd('/project')).toBe(false);
    expect(
      projectVisibleHistory(
        [
          message('short', 'user', 'PIN-123'),
          {
            type: 'custom_message',
            id: 'report',
            display: true,
            customType: 'pikit.agent-report',
            content: 'value sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
            details: { agentId: 'agent', name: 'PIN-123' },
          },
        ],
        redaction.extraPatterns(),
      ),
    ).toEqual([
      { id: 'short', sourceEntryId: 'short', type: 'message', role: 'user', text: '[redacted fixture]' },
      {
        id: 'report',
        sourceEntryId: 'report',
        type: 'agent_report',
        role: 'user',
        text: 'value [redacted anthropic key …6789]',
        agent: { id: 'agent', name: '[redacted fixture]' },
      },
    ]);
  });

  it('binds the ordered model-bound policy and invalidates it even if the old policy is restored', () => {
    const patterns = [
      { name: 'alpha', regex: 'PIN-123' },
      { name: 'beta', regex: 'PIN' },
    ];
    const redaction = new RedactionService(
      { getSetting: () => ({ patterns }), setSetting: () => undefined } as never,
      {} as never,
    );
    const initial = redaction.historyPolicy();
    redaction.save({ offFor: ['/project'], patterns });
    expect(redaction.historyPolicy()).toEqual(initial);
    redaction.save({ offFor: [], patterns: [...patterns].reverse() });
    expect(redaction.historyPolicy().identity).not.toBe(initial.identity);
    expect(projectVisibleHistory([message('one', 'user', 'PIN-123')], redaction.historyPolicy().patterns)[0].text).toBe(
      '[redacted beta]-123',
    );
    redaction.save({ offFor: [], patterns });
    expect(redaction.historyPolicy().identity).not.toBe(initial.identity);
  });
});
