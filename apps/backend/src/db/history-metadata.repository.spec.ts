import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseService } from './database.service';
import { HistoryMetadataRepository } from './history-metadata.repository';
import { MetaRepository } from './meta.repository';
import { ThreadsRepository } from './threads.repository';

it('persists navigation generation and a private cursor signing key across database reopen', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pk-history-metadata-'));
  let database = await DatabaseService.create({ dataDir });
  try {
    const threads = new ThreadsRepository(database);
    await threads.insertDraft({
      id: 'thread',
      sessionPath: join(dataDir, 'thread.jsonl'),
      cwd: dataDir,
      baseCommit: null,
    });
    const initial = new HistoryMetadataRepository(database);
    expect(await initial.generation('thread')).toBe(0);
    await initial.bumpGeneration('thread');
    await initial.bumpGeneration('thread');
    const key = await initial.cursorSigningKey();
    expect(key.byteLength).toBe(32);
    expect(await new MetaRepository(database).allSettings()).toEqual({});
    await database.onApplicationShutdown();
    database = await DatabaseService.create({ dataDir });
    const restarted = new HistoryMetadataRepository(database);
    expect(await restarted.generation('thread')).toBe(2);
    expect(await restarted.cursorSigningKey()).toEqual(key);
  } finally {
    await database.onApplicationShutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
