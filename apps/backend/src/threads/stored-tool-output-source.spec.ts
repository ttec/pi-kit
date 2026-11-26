import { ThreadProtectionTesting } from '../pi/thread-protection.testing';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import { HistoryMetadataRepository } from '../db/history-metadata.repository';
import { MetaRepository } from '../db/meta.repository';
import { RedactionService } from '../db/redaction.service';
import { ThreadsRepository } from '../db/threads.repository';
import { PiSessionService } from '../pi/pi-session.service';
import { HistoryCursorStore } from './history-cursors';
import * as processing from './history-processing';
import { HistorySnapshots } from './history-snapshots';
import { StoredToolOutputService } from './stored-tool-output.service';
import { ThreadsService } from './threads.service';
import { WorkHistorySource } from './work-history-source.service';

vi.mock('../pi/load-pi', async (original) => {
  const pi = await import('@earendil-works/pi-coding-agent');
  return { ...(await original<typeof import('../pi/load-pi')>()), loadPi: () => Promise.resolve(pi) };
});

it.each(['closed', 'open'] as const)(
  'reads the selected stored prefix and rechecks %s-source mutation after the chunk worker',
  async (mode) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'pk-stored-output-')));
    const db = await DatabaseService.create({ dataDir: join(root, 'data') });
    try {
      const rows = new ThreadsRepository(db);
      const meta = new MetaRepository(db);
      const metadata = new HistoryMetadataRepository(db);
      const sessions = new PiSessionService({} as never, {} as never, {} as never, ThreadProtectionTesting.bypass());
      const threads = new ThreadsService(
        rows,
        {} as never,
        meta,
        sessions,
        {} as never,
        {} as never,
        {} as never,
        { defaultCwd: root } as never,
        ThreadProtectionTesting.bypass(),
      );
      const redaction = new RedactionService(meta, rows);
      await redaction.save({ offFor: [root], patterns: [{ name: 'private value', regex: 'PRIVATE' }] });
      expect(redaction.enabledForCwd(root)).toBe(false);
      const source = new WorkHistorySource(threads, sessions, metadata);
      const snapshots = new HistorySnapshots(new HistoryCursorStore(await metadata.cursorSigningKey()), () =>
        redaction.historyPolicy(),
      );
      const service = new StoredToolOutputService(snapshots, source);
      const path = join(root, 'session.jsonl');
      const secret = `sk-${'Q'.repeat(40)}`;
      const records = [
        { type: 'session', version: 3, id: 'stored', cwd: root },
        {
          type: 'message',
          id: 'assistant',
          parentId: null,
          message: {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'call', name: 'bash', arguments: { path: join(root, 'not-output.txt') } },
            ],
          },
        },
        {
          type: 'message',
          id: 'abandoned',
          parentId: 'assistant',
          message: { role: 'toolResult', toolCallId: 'call', toolName: 'bash', content: 'other branch' },
        },
        {
          type: 'message',
          id: 'selected',
          parentId: 'assistant',
          message: {
            role: 'toolResult',
            toolCallId: 'call',
            toolName: `tool ${secret}`,
            content: [
              { type: 'text', text: `${secret} PRIVATE ` },
              { type: 'image', data: 'media-secret' },
              { type: 'text', text: '😀'.repeat(9000) },
            ],
            details: { truncation: { truncated: true } },
          },
        },
      ];
      writeFileSync(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
      writeFileSync(join(root, 'not-output.txt'), 'CURRENT FILE MUST NOT BE READ');
      await rows.insertDraft({ id: 'stored', sessionPath: path, cwd: root, baseCommit: null });
      const instanceId = '7fc915e5-177b-497f-9d7b-2d2e9c6e0093';
      const access = {
        authorize: () => ({ principalId: 'principal', connectionId: 'connection', ownerInstanceId: instanceId }),
      };
      const get = async (entryId: string, cursor?: string) =>
        await service.get(access, {
          v: 1,
          callId: '3c71b48d-5ca7-4c3e-a9eb-9b3bb48c2bc9',
          op: 'getStoredToolOutput',
          params: { chatRef: { type: 'work', instanceId, threadId: 'stored' }, entryId, cursor },
        });
      await expect(get('abandoned')).rejects.toMatchObject({ code: 'TOOL_OUTPUT_NOT_AVAILABLE' });
      const first = await get('selected');
      expect(first.text).toContain('[redacted openai key …QQQQ] [redacted private value]');
      expect(first.toolName).toBe('tool [redacted openai key …QQQQ]');
      expect(first.storedTruncated).toBe(true);
      expect(JSON.stringify(first)).not.toMatch(/CURRENT FILE|media-secret|sk-QQ/);
      expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(32768);
      appendFileSync(
        path,
        JSON.stringify({
          type: 'message',
          id: 'append',
          parentId: 'selected',
          message: { role: 'user', content: 'later' },
        }) + '\n',
      );
      const second = await get('selected', first.nextCursor);
      expect(second).toMatchObject({
        snapshotId: first.snapshotId,
        offset: first.nextOffset,
        nextOffset: 9052,
        complete: true,
      });
      expect(await get('selected', first.nextCursor)).toEqual(second);
      expect(sessions.has('stored')).toBe(false);
      const { SessionManager } = await import('@earendil-works/pi-coding-agent');
      const live = mode === 'open' ? SessionManager.open(path) : undefined;
      const liveSpy = live
        ? vi
            .spyOn(sessions['lifecycle'], 'threads', 'get')
            .mockReturnValue(new Map([['stored', { session: { sessionManager: live, sessionFile: path } }]]) as never)
        : undefined;
      const inode = statSync(path, { bigint: true }).ino;
      const run = processing.runHistoryJob;
      let chunks = 0;
      const worker = vi.spyOn(processing, 'runHistoryJob').mockImplementation(async (job, input, budget) => {
        const pending = await run(job, input, budget);
        if (job === 'storedToolChunk') {
          chunks++;
          if (live) {
            const selected = live.getEntry('selected');
            if (selected?.type !== 'message' || selected.message.role !== 'toolResult')
              throw new Error('Missing stored fixture');
            const block = selected.message.content[0];
            if (block.type !== 'text') throw new Error('Missing stored text');
            block.text = block.text.replace('PRIVATE', 'CHANGED');
          }
          writeFileSync(path, readFileSync(path, 'utf8').replace('PRIVATE', 'CHANGED'));
          expect(statSync(path, { bigint: true }).ino).toBe(inode);
        }
        return pending;
      });
      try {
        await expect(get('selected')).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
        expect(chunks).toBe(1);
      } finally {
        worker.mockRestore();
        liveSpy?.mockRestore();
      }
    } finally {
      await db.onApplicationShutdown();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
