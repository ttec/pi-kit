import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, linkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DB_KEY_ACCOUNT } from '@pi-kit/protocol';
import { MemorySecretStore } from '@pi-kit/secret-store';
import { DatabaseService, DB_FILE } from './database.service';
import { isPlainDatabase, newDatabaseKey } from './encryption';
import { PROFILE_MUTEX_FILE } from './profile-ownership';

const require = createRequire(import.meta.url);
const nativePackage = require.resolve('better-sqlite3-multiple-ciphers');
// This child models the pre-fence SQLite opener used by the previous backend.
const legacy = `
  const Database = require(process.argv[1]);
  let db;
  try {
    db = new Database(process.argv[2], { timeout: 0 });
    db.pragma('journal_mode = WAL');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    process.send({ ready: true, inTransaction: db.inTransaction });
    process.once('message', () => { db.close(); process.disconnect(); });
  } catch (error) {
    db?.close();
    process.send({ code: error.code });
    process.disconnect();
  }
`;

let scratchRoot: string;
let scratch: string;
let children: ChildProcess[];
let databases: DatabaseService[];

beforeEach(() => {
  vi.stubEnv('PI_KIT_DB_KEY', undefined);
  const testRoot = fileURLToPath(new URL('../../../../tmp/t20a-profile-tests', import.meta.url));
  mkdirSync(testRoot, { recursive: true });
  scratchRoot = realpathSync.native(testRoot);
  scratch = mkdtempSync(join(scratchRoot, 'profile-'));
  children = [];
  databases = [];
});
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  for (const database of databases) database.onApplicationShutdown();
  vi.unstubAllEnvs();
  if (dirname(realpathSync.native(scratch)) !== scratchRoot) throw new Error('Unexpected scratch profile path.');
  rmSync(scratch, { recursive: true, force: true });
});

async function legacyOpener(path: string) {
  const child = spawn(process.execPath, ['-e', legacy, nativePackage, path], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  });
  children.push(child);
  const [result] = await once(child, 'message');
  return result as { ready?: boolean; inTransaction?: boolean; code?: string };
}

async function own(dataDir: string, store?: MemorySecretStore, protect = false) {
  const db = await DatabaseService.createOwned({ dataDir }, store, () => protect);
  databases.push(db);
  return db;
}

describe('production database ownership', () => {
  it('fences legacy and new same-profile openers through a directory alias while allowing an independent profile', async () => {
    const dataDir = join(scratch, 'entry');
    const database = await own(dataDir);
    expect(database.ownsProfile()).toBe(true);
    database.db.prepare('INSERT INTO settings VALUES (?, ?)').run('owned', 'true');
    const alias = join(scratch, 'alias');
    symlinkSync(dataDir, alias, 'junction');
    await expect(own(alias)).rejects.toMatchObject({ reason: 'database-in-use' });
    expect(await legacyOpener(join(alias, DB_FILE))).toMatchObject({ code: expect.stringMatching(/^SQLITE_BUSY/) });
    expect((await own(join(scratch, 'independent'))).ownsProfile()).toBe(true);
    database.onApplicationShutdown();
    expect(database.ownsProfile()).toBe(false);

    const reopened = await own(alias);
    expect(reopened.path).toBe(join(realpathSync.native(dataDir), DB_FILE));
    expect(reopened.db.prepare("SELECT value_json FROM settings WHERE key = 'owned'").get()).toEqual({
      value_json: 'true',
    });
  });

  it('refuses an idle legacy WAL opener before touching the stored profile, then acquires after exit', async () => {
    const seed = new DatabaseService({ dataDir: scratch });
    seed.db.prepare('INSERT INTO settings VALUES (?, ?)').run('legacy', 'true');
    seed.onApplicationShutdown();
    const path = join(scratch, DB_FILE);
    expect(await legacyOpener(path)).toEqual({ ready: true, inTransaction: false });
    const before = readFileSync(path);
    const store = new MemorySecretStore();
    await expect(own(scratch, store, true)).rejects.toMatchObject({ reason: 'database-in-use' });
    expect(store.get(DB_KEY_ACCOUNT)).toBeUndefined();
    expect(readFileSync(path)).toEqual(before);
    const child = children[0];
    const exited = once(child, 'exit');
    child.send('stop');
    await exited;
    expect((await own(scratch)).ownsProfile()).toBe(true);
  });

  it('retains the original across owned protection conversion and verifies the new key on the owning connection', async () => {
    const seed = await own(scratch);
    seed.db.prepare('INSERT INTO settings VALUES (?, ?)').run('keep', '1');
    seed.onApplicationShutdown();

    const store = new MemorySecretStore();
    const encrypted = await own(scratch, store, true);
    expect(encrypted.ownsProfile()).toBe(true);
    expect(encrypted.protection.state).toBe('encrypted');
    expect(encrypted.db.prepare("SELECT value_json FROM settings WHERE key = 'keep'").get()).toEqual({
      value_json: '1',
    });
    encrypted.onApplicationShutdown();
    const path = join(scratch, DB_FILE);
    expect(isPlainDatabase(path)).toBe(false);
    const original = store.get(DB_KEY_ACCOUNT) as string;
    const bytes = readFileSync(path);
    store.set(DB_KEY_ACCOUNT, newDatabaseKey());
    await expect(own(scratch, store)).rejects.toThrow(/does not open/);
    expect(readFileSync(path)).toEqual(bytes);
    store.set(DB_KEY_ACCOUNT, original);
    expect((await own(scratch, store)).ownsProfile()).toBe(true);
  });

  it('keeps ownership during async module cleanup and releases it after closing the database', async () => {
    const database = await own(scratch);
    let finished = false;
    const app = await Test.createTestingModule({
      providers: [
        { provide: DatabaseService, useValue: database },
        {
          provide: 'storage-dependent',
          useValue: {
            async onModuleDestroy() {
              await new Promise<void>((resolve) => setImmediate(resolve));
              expect(database.ownsProfile()).toBe(true);
              await expect(own(scratch)).rejects.toMatchObject({ reason: 'database-in-use' });
              database.db.prepare('INSERT INTO settings VALUES (?, ?)').run('shutdown', 'true');
              finished = true;
            },
          },
        },
      ],
    }).compile();
    await app.close();
    expect(finished).toBe(true);
    expect(database.ownsProfile()).toBe(false);
    const reopened = await own(scratch);
    expect(reopened.db.prepare("SELECT value_json FROM settings WHERE key = 'shutdown'").get()).toEqual({
      value_json: 'true',
    });
  });

  it('releases both native locks after an owning process exits abruptly', async () => {
    const path = join(scratch, 'native-owner.cjs');
    await build({
      entryPoints: [fileURLToPath(new URL('./profile-ownership.ts', import.meta.url))],
      outfile: path,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['better-sqlite3-multiple-ciphers'],
    });
    const dataDir = join(scratch, 'entry');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      const { ProfileOwnership } = require(process.argv[1]);
      const { join } = require('node:path');
      const owner = ProfileOwnership.acquire(process.argv[2]);
      const db = owner.openExclusive(join(owner.directory, process.argv[3]));
      db.pragma('journal_mode = WAL');
      process.send({ owned: owner.held && db.open });
      process.on('message', () => undefined);
    `,
        path,
        dataDir,
        DB_FILE,
      ],
      {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        windowsHide: true,
      },
    );
    children.push(child);
    expect((await once(child, 'message'))[0]).toEqual({ owned: true });
    await expect(own(dataDir)).rejects.toMatchObject({ reason: 'database-in-use' });
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    expect((await own(dataDir)).ownsProfile()).toBe(true);
  });

  it('refuses linked main or mutex files without treating them as profile ownership', async () => {
    const seed = await own(scratch);
    seed.onApplicationShutdown();
    linkSync(join(scratch, DB_FILE), join(scratch, 'main-alias.sqlite'));
    await expect(own(scratch)).rejects.toMatchObject({ reason: 'database-ownership' });
    linkSync(join(scratch, PROFILE_MUTEX_FILE), join(scratch, 'mutex-alias.sqlite'));
    await expect(own(scratch)).rejects.toMatchObject({ reason: 'database-ownership' });
  });
});
