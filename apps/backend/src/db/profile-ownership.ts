import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { useKey } from './encryption';

export const PROFILE_MUTEX_FILE = '.pi-kit-profile-owner.sqlite';

/** Startup refusal carries no authority to recreate or repair storage. */
export class ProfileOwnershipError extends Error {
  constructor(
    readonly reason: 'database-in-use' | 'database-ownership',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function isSqliteBusy(error: unknown): boolean {
  return error instanceof Database.SqliteError && /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(error.code);
}

function inUse(directory: string, cause: unknown) {
  return new ProfileOwnershipError(
    'database-in-use',
    `Another backend or database reader is using ${directory}. Close that process or use a different data directory, then start pi-kit again.`,
    { cause },
  );
}

/** Allow directory aliases, but never use SQLite through a separate link to one of its storage files. */
export function inspectProfileFile(path: string) {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n)
      throw new ProfileOwnershipError(
        'database-ownership',
        `The storage file ${path} must be a regular file with one link. Use the original local data directory.`,
      );
    return { identity: `${stat.dev}:${stat.ino}`, nonempty: stat.size > 0n };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function inspectSqliteFiles(path: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) inspectProfileFile(path + suffix);
  return inspectProfileFile(path);
}

function assertStableFile(path: string, before: ReturnType<typeof inspectProfileFile>): void {
  const after = inspectProfileFile(path);
  if (!after || (before && after.identity !== before.identity))
    throw new ProfileOwnershipError(
      'database-ownership',
      `The storage file ${path} changed during startup. Close pi-kit and restore the original data directory before retrying.`,
    );
}

/**
 * The permanent mutex pathname is never unlinked. The OS releases SQLite's lock on close or process death.
 * It spans replacement of the main file for all participating backends, independently of host IPC.
 */
export class ProfileOwnership {
  private constructor(
    readonly directory: string,
    private readonly mutex: Database.Database,
  ) {}

  static acquire(dataDir: string): ProfileOwnership {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const directory = realpathSync.native(dataDir);
    const path = join(directory, PROFILE_MUTEX_FILE);
    const before = inspectSqliteFiles(path);
    let mutex: Database.Database | undefined;
    try {
      mutex = new Database(path, { timeout: 0, fileMustExist: before !== undefined });
      mutex.exec('BEGIN IMMEDIATE');
      assertStableFile(path, before);
      return new ProfileOwnership(directory, mutex);
    } catch (error) {
      mutex?.close();
      if (isSqliteBusy(error)) throw inUse(directory, error);
      throw error;
    }
  }

  /** The main connection keeps the real EXCLUSIVE lock after this no-data-change transaction commits. */
  openExclusive(path: string, key?: string): Database.Database {
    const before = inspectSqliteFiles(path);
    let db: Database.Database | undefined;
    try {
      db = new Database(path, { timeout: 0, fileMustExist: before !== undefined });
      if (db.pragma('locking_mode = EXCLUSIVE', { simple: true }) !== 'exclusive')
        throw new ProfileOwnershipError('database-ownership', 'Exclusive database access is unavailable.');
      if (key) useKey(db, key);
      db.exec('BEGIN EXCLUSIVE; COMMIT');
      db.prepare('SELECT count(*) FROM sqlite_master').get();
      assertStableFile(path, before);
      return db;
    } catch (error) {
      db?.close();
      if (isSqliteBusy(error)) throw inUse(this.directory, error);
      throw error;
    }
  }

  get held(): boolean {
    return this.mutex.open && this.mutex.inTransaction;
  }

  close(): void {
    if (this.mutex.open) this.mutex.close();
  }
}
