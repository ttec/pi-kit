import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AsyncSqlite } from './async-sqlite';
import { DatabaseService } from './database.service';

it('reopens a legacy Voice profile with ordinary WAL access and preserves retired evidence', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pk-voice-startup-'));
  let database: DatabaseService | undefined;
  let reader: AsyncSqlite | undefined;
  try {
    database = await DatabaseService.create({ dataDir });
    await database.db.prepare('INSERT INTO work_delivery_enrollment VALUES (1, ?)').run('historical enrollment');
    await database.db.prepare('INSERT INTO work_delivery_continuity VALUES (1, ?)').run('historical continuity');
    await database.onApplicationShutdown();
    const files = ['.pi-kit-profile-owner.sqlite', `${dataDir}.work-delivery-witness.sqlite`];
    const paths = [join(dataDir, files[0]), files[1]];
    for (const path of paths) writeFileSync(path, 'retained historical evidence');
    try {
      database = await DatabaseService.create({ dataDir });
      expect(await database.db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(await database.db.pragma('locking_mode', { simple: true })).toBe('normal');
      reader = await AsyncSqlite.open(database.path);
      expect(await reader.prepare('SELECT record_json FROM work_delivery_enrollment').get()).toEqual({
        record_json: 'historical enrollment',
      });
      expect(await database.db.prepare('SELECT record_json FROM work_delivery_continuity').get()).toEqual({
        record_json: 'historical continuity',
      });
      for (const path of paths) expect(readFileSync(path, 'utf8')).toBe('retained historical evidence');
    } finally {
      await reader?.close();
      await database?.onApplicationShutdown();
      // The witness lives beside the scratch profile, just as it did in v1.
      rmSync(paths[1], { force: true });
    }
  } finally {
    await database?.onApplicationShutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
