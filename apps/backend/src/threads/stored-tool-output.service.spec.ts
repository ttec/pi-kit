import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import { GetStoredToolOutputReplySchema, type ChatRef, type RedactionPattern } from '@pi-kit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { ChatHistoryService } from './chat-history.service';
import { HistoryBudget } from './history-budget';
import { HistoryCursorStore } from './history-cursors';
import * as processing from './history-processing';
import { HistorySnapshots, type HistorySource } from './history-snapshots';
import { projectVisibleHistory } from './selected-branch';
import { StoredToolOutputService } from './stored-tool-output.service';

const chatRef = { type: 'work', instanceId: '7fc915e5-177b-497f-9d7b-2d2e9c6e0093', threadId: 'thread' } as const;
const callId = '3c71b48d-5ca7-4c3e-a9eb-9b3bb48c2bc9';
const entry = (id: string, message: object): PiSessionEntry => ({ type: 'message', id, parentId: null, message });
const assistant = entry('assistant', {
  role: 'assistant',
  content: [
    { type: 'toolCall', id: 'call', name: 'bash', arguments: { path: '/never/read', url: 'https://never.invalid' } },
  ],
});
const result = (content: unknown, more: object = {}) =>
  entry('result', { role: 'toolResult', toolCallId: 'call', toolName: 'bash', content, ...more });

function fixture(entries: PiSessionEntry[], patterns: readonly RedactionPattern[] = []) {
  let denied = false;
  let policy = 'policy';
  const access = {
    authorize: vi.fn((_ref: ChatRef) => {
      if (denied) throw Object.assign(new Error('Denied'), { code: 'ACCESS_DENIED' });
      return { principalId: 'principal', connectionId: 'connection', ownerInstanceId: chatRef.instanceId };
    }),
  };
  const source: HistorySource<PiSessionEntry> = {
    read: async () => ({ entries, identity: { session: 'thread' }, generation: 0 }),
    project: (rows, extra, budget) => projectVisibleHistory(rows, extra, (bytes) => budget.check(0, bytes)),
  };
  const clock = { now: 0 };
  const snapshots = new HistorySnapshots(new HistoryCursorStore(Buffer.alloc(32, 3), () => clock.now), () => ({
    patterns,
    identity: policy,
  }));
  const service = new StoredToolOutputService(snapshots, source);
  const history = new ChatHistoryService(snapshots, source);
  const get = (entryId = 'result', cursor?: string) =>
    service.get(access, { v: 1, callId, op: 'getStoredToolOutput', params: { chatRef, entryId, cursor } });
  return {
    entries,
    get,
    history,
    access,
    clock,
    deny: () => {
      denied = true;
    },
    changePolicy: () => {
      policy = 'changed';
    },
  };
}

describe('explicit stored tool output', () => {
  it('concatenates stored text blocks directly, skips media, and preserves only safe metadata', async () => {
    const { get } = fixture([
      assistant,
      result(
        [
          { type: 'text', text: 'one' },
          { type: 'image', data: 'secret image' },
          { type: 'text', text: 'two' },
        ],
        { isError: true, details: { truncation: { truncated: true }, path: '/never/read' } },
      ),
    ]);
    const page = await get();
    expect(page).toMatchObject({
      text: 'onetwo',
      toolName: 'bash',
      isError: true,
      storedTruncated: true,
      offset: 0,
      nextOffset: 6,
      complete: true,
    });
    expect(GetStoredToolOutputReplySchema.safeParse({ v: 1, callId, ok: true, result: page }).success).toBe(true);
    expect(JSON.stringify(page)).not.toMatch(/never|secret image|arguments/);
  });

  it('reads explicitly identified bare bash and empty stored outputs', async () => {
    expect(
      await fixture([
        entry('bash', { role: 'bashExecution', output: '', command: '/never/read', exitCode: 1, truncated: true }),
      ]).get('bash'),
    ).toMatchObject({
      text: '',
      toolName: 'bash',
      isError: true,
      storedTruncated: true,
      complete: true,
      nextOffset: 0,
    });
    expect(await fixture([assistant, result([{ type: 'text', text: '' }])]).get()).toMatchObject({
      text: '',
      complete: true,
    });
  });

  it('redacts secrets spanning stored text blocks before selecting a chunk', async () => {
    const { get } = fixture([
      assistant,
      result([
        { type: 'text', text: 'sk-' },
        { type: 'image', data: 'ignored' },
        { type: 'text', text: 'A'.repeat(40) },
      ]),
    ]);
    expect(await get()).toMatchObject({ text: '[redacted openai key …AAAA]', nextOffset: 43, complete: true });
  });

  it('rejects absent, unassociated, other-branch, virtual, and attachment-only output without dereferencing', async () => {
    for (const entries of [
      [assistant],
      [result('orphan')],
      [assistant, result([{ type: 'image', url: 'https://never.invalid' }])],
      [entry('result', { role: 'bashExecution', command: '/never/read' })],
    ]) {
      await expect(fixture(entries).get()).rejects.toMatchObject({ code: 'TOOL_OUTPUT_NOT_AVAILABLE' });
    }
    await expect(fixture([assistant, result('stored')]).get('other-branch')).rejects.toMatchObject({
      code: 'TOOL_OUTPUT_NOT_AVAILABLE',
    });
    await expect(fixture([assistant]).get('call')).rejects.toMatchObject({ code: 'TOOL_OUTPUT_NOT_AVAILABLE' });
    expect(
      await fixture([assistant, result('The bash call was interrupted and has no result.', { isError: true })]).get(),
    ).toMatchObject({ text: 'The bash call was interrupted and has no result.' });
  });

  it('binds original output bytes, repeats cursors stably, and clips later appends', async () => {
    const state = fixture([assistant, result('x'.repeat(70000))]);
    const first = await state.get();
    state.entries.push(entry('later', { role: 'user', content: 'later' }));
    const second = await state.get('result', first.nextCursor);
    expect(second).toMatchObject({ offset: 32768, nextOffset: 65536, complete: false, snapshotId: first.snapshotId });
    expect(await state.get('result', first.nextCursor)).toEqual(second);
    state.entries[1] = result('y'.repeat(70000));
    await expect(state.get('result', first.nextCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
  });

  it('rechecks authority and policy and binds the requested entry', async () => {
    const state = fixture([assistant, result('x'.repeat(40000))]);
    const first = await state.get();
    await expect(state.get('other', first.nextCursor)).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
    state.changePolicy();
    await expect(state.get('result', first.nextCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    state.deny();
    await expect(state.get('result', first.nextCursor)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });

  it('detects distinct stored surrogate code units even when their redacted output agrees', async () => {
    const state = fixture(
      [assistant, result('\ud800' + 'x'.repeat(40000))],
      [{ kind: 'stored unit', pattern: /[\ud800-\udfff]/g }],
    );
    const first = await state.get();
    state.entries[1] = result('\udc00' + 'x'.repeat(40000));
    await expect(state.get('result', first.nextCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
  });

  it.each(['success', 'cancelled'] as const)('rechecks access after a %s chunk worker', async (outcome) => {
    const state = fixture(
      [assistant, result('a'.repeat(26))],
      [{ kind: 'configured', pattern: outcome === 'cancelled' ? /(a+)+b/g : /unmatched/g }],
    );
    const run = processing.runHistoryJob;
    const worker = vi.spyOn(processing, 'runHistoryJob').mockImplementation((job, input, budget) => {
      const pending = run(job, input, outcome === 'cancelled' ? new HistoryBudget(500) : budget);
      state.deny();
      return pending;
    });
    try {
      await expect(state.get()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect(worker).toHaveBeenCalledOnce();
      expect(worker.mock.calls[0][0]).toBe('storedToolChunk');
    } finally {
      worker.mockRestore();
    }
  });

  it('rejects a redaction-policy change during the chunk worker', async () => {
    const state = fixture([assistant, result('stored output')]);
    const run = processing.runHistoryJob;
    const worker = vi.spyOn(processing, 'runHistoryJob').mockImplementation((job, input, budget) => {
      const pending = run(job, input, budget);
      state.changePolicy();
      return pending;
    });
    try {
      await expect(state.get()).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    } finally {
      worker.mockRestore();
    }
  });

  it('uses the history/search quota and initial fifteen-minute expiry', async () => {
    const state = fixture([
      assistant,
      result('x'.repeat(40000)),
      ...Array.from({ length: 51 }, (_, i) => entry(`user-${i}`, { role: 'user', content: 'match' })),
    ]);
    const first = await state.get();
    for (let i = 0; i < 100; i++) {
      if (i % 2)
        await state.history.get(state.access, {
          v: 1,
          callId,
          op: 'getChatHistory',
          params: { chatRef, selection: { kind: 'all' } },
        });
      else
        await state.history.search(state.access, {
          v: 1,
          callId,
          op: 'searchChatHistory',
          params: { chatRef, query: 'match', before: 0, after: 0 },
        });
    }
    await expect(state.get('result', first.nextCursor)).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
    const fresh = await state.get();
    state.clock.now = 15 * 60 * 1000;
    await expect(state.get('result', fresh.nextCursor)).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
  });

  it('does not renew the snapshot expiry when output pagination advances', async () => {
    const state = fixture([assistant, result('x'.repeat(100000))]);
    const first = await state.get();
    state.clock.now = 10 * 60 * 1000;
    const second = await state.get('result', first.nextCursor);
    expect(second.nextCursor).toBeDefined();
    state.clock.now = 15 * 60 * 1000;
    await expect(state.get('result', second.nextCursor)).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
  });

  it('enforces the entire reply ceiling including unbounded stored metadata', async () => {
    const { get } = fixture([assistant, result('text', { toolName: 'n'.repeat(1024 * 1024) })]);
    await expect(get()).rejects.toMatchObject({ code: 'HISTORY_LIMIT_EXCEEDED' });
    const sample = await fixture([assistant, result('text')]).get();
    const fittingPageName = 'n'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(sample)) + 4);
    expect(Buffer.byteLength(JSON.stringify({ ...sample, toolName: fittingPageName }))).toBe(1024 * 1024);
    await expect(fixture([assistant, result('text', { toolName: fittingPageName })]).get()).rejects.toMatchObject({
      code: 'HISTORY_LIMIT_EXCEEDED',
    });
  });
});
