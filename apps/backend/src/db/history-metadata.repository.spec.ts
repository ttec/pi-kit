import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseService } from './database.service';
import { HistoryMetadataRepository } from './history-metadata.repository';
import { MetaRepository } from './meta.repository';
import { ThreadsRepository } from './threads.repository';

it('persists navigation generation and a private cursor signing key across database reopen', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pk-history-metadata-'));
  let database = new DatabaseService({ dataDir });
  try {
    const threads = new ThreadsRepository(database);
    threads.insertDraft({ id: 'thread', sessionPath: join(dataDir, 'thread.jsonl'), cwd: dataDir, baseCommit: null });
    const initial = new HistoryMetadataRepository(database);
    expect(initial.generation('thread')).toBe(0);
    initial.bumpGeneration('thread');
    initial.bumpGeneration('thread');
    const key = initial.cursorSigningKey();
    expect(key.byteLength).toBe(32);
    expect(new MetaRepository(database).allSettings()).toEqual({});
    database.onApplicationShutdown();
    database = new DatabaseService({ dataDir });
    const restarted = new HistoryMetadataRepository(database);
    expect(restarted.generation('thread')).toBe(2);
    expect(restarted.cursorSigningKey()).toEqual(key);
  } finally {
    database.onApplicationShutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
