import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { DB_KEY_ACCOUNT, type DatabaseProtection } from '@pi-kit/protocol';
import type { SecretStore } from '@pi-kit/secret-store';
import Database from 'better-sqlite3-multiple-ciphers';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { BackendConfig } from '../app/config';
import { CONFIG } from '../app/config.token';
import { databaseFileIdentity, type ExistingDatabaseIdentity } from './database-file-identity';
import {
  assertNoPendingDatabaseTransition,
  encryptDatabaseFile,
  isPlainDatabase,
  keyOpens,
  newDatabaseKey,
  useKey,
} from './encryption';
import { inspectProfileFile, ProfileOwnership, ProfileOwnershipError } from './profile-ownership';

export const DB_FILE = 'pi-kit.sqlite';
export const BG_DB_FILE = 'bg-agents.sqlite';
interface DatabaseKey {
  key?: string;
  reason?: string;
}

interface OwnedDatabase {
  profile: ProfileOwnership;
  connection: Database.Database;
}

const protectionOff: DatabaseKey = { reason: 'Protected storage is off. You can enable it in Settings.' };

/** Damaged; the desktop may offer recreation. Never thrown for key/version problems. */
export class DatabaseBrokenError extends Error {}
/** Incompatible schema is not corruption. Never offer destructive recreation on this error. */
export class DatabaseVersionError extends Error {}

/**
 * Owns the SQLite connection and applies the plain SQL files in `migrations/`
 * in name order at construction, each in its own transaction, recorded in `schema_migrations`. The
 * connection is open once the service exists, so repositories can use it from their constructors.
 *
 * Protection follows the startup preference: fresh macOS profiles use private plaintext storage;
 * opted-in profiles use `better-sqlite3-multiple-ciphers` with a random 256-bit key held as `pi-kit/db`.
 * Opt-in encrypts plaintext files on restart. Opt-out never decrypts existing data; encrypted
 * files and interrupted-transition originals are retained when access or verification fails.
 */
@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  readonly db: Database.Database;
  /** Typed queries share the already-keyed connection and its shutdown owner. */
  readonly orm: BetterSQLite3Database;
  readonly path: string;
  /** What Settings › Advanced says about the file. */
  readonly protection: Pick<DatabaseProtection, 'state' | 'path' | 'reason'>;
  private readonly key: string | undefined;

  constructor(
    @Inject(CONFIG) config: Pick<BackendConfig, 'dataDir'>,
    keyed: DatabaseKey = { reason: 'No credential store is configured for this backend.' },
    existing?: ExistingDatabaseIdentity,
    private readonly owned?: OwnedDatabase,
  ) {
    if (!existing && !owned) mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    this.path = join(config.dataDir, DB_FILE);
    this.key = keyed.key;
    this.db = owned?.connection ?? this.open(this.key, existing);
    try {
      // Plain storage is still private to the OS user; WAL sidecars inherit these permissions.
      chmodSync(this.path, 0o600);
      this.protection = {
        state: this.key ? 'encrypted' : 'plain',
        path: this.path,
        ...(keyed.reason ? { reason: keyed.reason } : {}),
      };
      // WAL keeps committed rows recoverable after a killed process. Production access shares this connection.
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('busy_timeout = 5000');
      // 32 MB of decrypted pages in memory (the default is 2 MB).
      this.db.pragma('cache_size = -32768');
      // The WAL file shrinks back to 64 MB after a checkpoint instead of keeping the size of the biggest compaction it ever held.
      this.db.pragma('journal_size_limit = 67108864');
      this.migrate(join(__dirname, 'migrations'));
      this.orm = drizzle(this.db);
    } catch (error) {
      this.db.close();
      if (isCorruption(error))
        throw new DatabaseBrokenError(`${this.path} is damaged (${(error as Error).message}).`, { cause: error });
      throw error;
    }
  }

  /** Security-sensitive writes fsync the WAL before acknowledging; ordinary writes keep `synchronous = NORMAL`. */
  durable<T>(write: () => T): T {
    const previous = this.db.pragma('synchronous', { simple: true }) as number;
    this.db.pragma('synchronous = FULL');
    try {
      return write();
    } finally {
      this.db.pragma(`synchronous = ${previous}`);
    }
  }

  /** Isolated storage use. The runtime opens through createOwned. */
  static async create(
    config: Pick<BackendConfig, 'dataDir'>,
    secrets?: SecretStore,
    encryptionEnabled = true,
  ): Promise<DatabaseService> {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const path = join(config.dataDir, DB_FILE);
    assertNoPendingDatabaseTransition(path);
    assertNoPendingDatabaseTransition(join(config.dataDir, BG_DB_FILE));
    const encrypted = [path, join(config.dataDir, BG_DB_FILE)].find(
      (file) => existsSync(file) && statSync(file).size > 0 && !isPlainDatabase(file),
    );
    if (!encryptionEnabled && !encrypted) {
      return new DatabaseService(config, protectionOff);
    }
    // Existing app or agents data always keeps its original protection, even after opting out.
    const keyed = await DatabaseService.resolveKey(encrypted ?? path, secrets);
    if (encrypted && (!keyed.key || !keyOpens(encrypted, keyed.key))) {
      throw new Error('The original key is required to open the encrypted database. The database was retained.');
    }
    return new DatabaseService(config, keyed);
  }

  /** Common owned startup for the standalone backend and the service-host child. */
  static async createOwned(
    config: Pick<BackendConfig, 'dataDir'>,
    secrets: SecretStore | undefined,
    encryptionEnabled: (dataDir: string) => boolean,
  ): Promise<DatabaseService> {
    const profile = ProfileOwnership.acquire(config.dataDir);
    const ownedConfig = { dataDir: profile.directory };
    const path = join(profile.directory, DB_FILE);
    const background = join(profile.directory, BG_DB_FILE);
    let db: Database.Database | undefined;
    let transition: ReturnType<typeof encryptDatabaseFile> | undefined;
    try {
      try {
        assertNoPendingDatabaseTransition(path);
        assertNoPendingDatabaseTransition(background);
      } catch (error) {
        throw new ProfileOwnershipError('database-ownership', (error as Error).message, { cause: error });
      }
      const mainExists = inspectProfileFile(path)?.nonempty ?? false;
      const plainMain = mainExists && isPlainDatabase(path);
      const encryptedMain = mainExists && !plainMain;
      const encryptedBackground = !!inspectProfileFile(background)?.nonempty && !isPlainDatabase(background);
      if (plainMain) db = profile.openExclusive(path);

      const wantsEncryption = encryptionEnabled(profile.directory) || encryptedMain || encryptedBackground;
      const encrypted = encryptedMain ? path : encryptedBackground ? background : undefined;
      const keyed = wantsEncryption
        ? await DatabaseService.resolveKey(encrypted ?? path, secrets, { deferVerification: true })
        : protectionOff;
      if (encrypted && !keyed.key)
        throw new Error('The original key is required to open the encrypted database. The database was retained.');
      if (encryptedBackground && !encryptedMain) profile.openExclusive(background, keyed.key).close();

      if (db && keyed.key) {
        try {
          transition = encryptDatabaseFile(path, keyed.key, db);
        } catch (error) {
          throw new ProfileOwnershipError(
            'database-ownership',
            'Could not safely complete the database protection change. The original was retained. Close all pi-kit backends before retrying.',
            { cause: error },
          );
        }
        db = undefined;
      }
      try {
        db ??= profile.openExclusive(path, keyed.key);
      } catch (error) {
        if (error instanceof ProfileOwnershipError) throw error;
        if (transition)
          throw new ProfileOwnershipError(
            'database-ownership',
            'Could not verify exclusive access to the encrypted replacement. The original database was retained.',
            { cause: error },
          );
        if (encryptedMain && error instanceof Database.SqliteError && error.code === 'SQLITE_NOTADB')
          throw new Error('The credential does not open the encrypted database. The database was retained.', {
            cause: error,
          });
        throw error;
      }
      const service = new DatabaseService(ownedConfig, keyed, undefined, { profile, connection: db });
      transition?.discardOriginal();
      if (keyed.key && keyed.key === process.env['PI_KIT_DB_KEY'])
        await DatabaseService.rememberRecoveryKey(secrets, keyed.key);
      return service;
    } catch (error) {
      // An unverified replacement may already be in use. Keep the original and its transition marker.
      if (db?.open) db.close();
      profile.close();
      throw error;
    }
  }

  /** A live production lease. Offline operations and test constructors have separate authority. */
  ownsProfile(): boolean {
    return (
      this.owned?.profile.held === true &&
      this.db.open &&
      this.db.pragma('locking_mode', { simple: true }) === 'exclusive'
    );
  }

  /** Keep both locks until session disposal and every module's asynchronous cleanup have finished. */
  onApplicationShutdown(): void {
    if (this.db.open) {
      // Lets SQLite refresh the statistics its planner uses for the queries this session ran.
      try {
        this.db.pragma('optimize');
      } catch {
        /* a read-only or busy file is closed anyway */
      }
      this.db.close();
    }
    this.owned?.profile.close();
  }

  /** The key, for the one-time "Export recovery key" (Settings › Advanced) and for nothing else. */
  recoveryKey(): string | undefined {
    return this.key;
  }

  /**
   * Which key opens the file, if any. `PI_KIT_DB_KEY` (a recovery key, 64 hex characters) wins and is written back into the store when the store has no entry. Otherwise the store's `pi-kit/db`; a
   * file that the key does not open is retained unchanged. Missing keys never cause a replacement database.
   */
  private static async resolveKey(
    path: string,
    secrets: SecretStore | undefined,
    options?: { deferVerification: true },
  ): Promise<DatabaseKey> {
    const recovery = process.env['PI_KIT_DB_KEY'];
    if (recovery && /^[0-9a-f]{64}$/.test(recovery)) {
      if (!options) await DatabaseService.rememberRecoveryKey(secrets, recovery);
      return { key: recovery };
    }
    if (!secrets) return { reason: 'No credential store is configured for this backend.' };
    if (!secrets.available()) {
      if (secrets.protected)
        throw new Error(
          'Biometric credential storage is unavailable. Use a signed pi-kit build with Keychain Sharing.',
        );
      return { reason: `There is no credential store on this machine, so the key cannot be kept (${secrets.label}).` };
    }
    try {
      const held = await secrets.get(DB_KEY_ACCOUNT);
      const exists = existsSync(path) && statSync(path).size > 0;
      if (held && (options || !exists || isPlainDatabase(path) || keyOpens(path, held))) return { key: held };
      if (exists && !isPlainDatabase(path)) {
        throw new Error(
          'The credential does not open the encrypted database. Restore its original key before retrying. The database was retained.',
        );
      }
      // New encryption is explicit; never replace the key of an unreadable existing file.
      const key = held ?? newDatabaseKey();
      if (!held) await secrets.set(DB_KEY_ACCOUNT, key);
      return { key };
    } catch (error) {
      if (secrets.protected || (existsSync(path) && statSync(path).size > 0 && !isPlainDatabase(path))) throw error;
      return {
        reason: `The credential store did not take the database key: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private static async rememberRecoveryKey(secrets: SecretStore | undefined, recovery: string): Promise<void> {
    try {
      if (secrets?.available() && !(await secrets.get(DB_KEY_ACCOUNT))) await secrets.set(DB_KEY_ACCOUNT, recovery);
    } catch {
      // The store is not needed to use a key that was handed over.
    }
  }

  private open(key: string | undefined, existing?: ExistingDatabaseIdentity): Database.Database {
    const openStored = (): Database.Database => {
      const db = new Database(this.path, { fileMustExist: !!existing });
      try {
        // Validate the captured path/protection before any constructor chmod, journal policy or migration write.
        if (
          existing &&
          (databaseFileIdentity(this.path) !== existing.fileIdentity ||
            existing.protection !== (isPlainDatabase(this.path) ? 'plain' : 'encrypted') ||
            existing.protection !== (key ? 'encrypted' : 'plain'))
        )
          throw new Error('The original database file or protection changed.');
        // Select retained admission before the first WAL read, avoiding competing NORMAL-to-EXCLUSIVE upgrades.
        // This connection-local mode selection does not publish or modify stored data.
        if (existing && db.pragma('locking_mode = EXCLUSIVE', { simple: true }) !== 'exclusive')
          throw new Error('Exclusive existing database access is required.');
        if (key) {
          useKey(db, key);
          db.prepare('SELECT count(*) FROM sqlite_master').get();
        }
        if (existing) {
          const owner = db.prepare('SELECT instance_id FROM instance_identity WHERE singleton = 1').get() as
            { instance_id: string } | undefined;
          if (owner?.instance_id !== existing.ownerInstanceId) throw new Error('The original owner changed.');
        }
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    };
    if (!key) {
      if (existsSync(this.path) && statSync(this.path).size > 0 && !isPlainDatabase(this.path)) {
        throw new Error(
          `${this.path} is encrypted and there is no key for it. Start pi-kit with PI_KIT_DB_KEY set to the recovery key, or move the file away (pi's session files rebuild the threads).`,
        );
      }
      return openStored();
    }
    if (existsSync(this.path) && isPlainDatabase(this.path)) {
      if (existing) throw new Error('The original database protection changed.');
      const result = encryptDatabaseFile(this.path, key);
      let db: Database.Database | undefined;
      try {
        db = openStored();
        result.discardOriginal();
        this.logger.log(
          `Encrypted the database (${Object.keys(result.tables).length} tables); the plaintext file was removed.`,
        );
        return db;
      } catch (error) {
        db?.close();
        result.restoreOriginal();
        throw error;
      }
    }
    return openStored();
  }

  /**
   * Applies the files of `migrations/` that this database has not seen, in name order, all in one `BEGIN IMMEDIATE` transaction so two
   * processes opening a fresh file do not both create the tables. Each file is recorded with a hash of its SQL (comments and spacing left
   * out): a database that recorded a file that is gone, or a different text of the same file, came from another pi-kit version and is refused.
   */
  private migrate(dir: string): void {
    const files = readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .sort()
      .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
    const applied = this.db
      .transaction(() => {
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, sha256 TEXT)',
        );
        const recorded = new Map(
          (this.db.prepare('SELECT * FROM schema_migrations').all() as { name: string; sha256?: string | null }[]).map(
            (row) => [row.name, row.sha256 ?? null],
          ),
        );
        const changed = [...recorded].filter(([name, hash]) => {
          const file = files.find((f) => f.name === name);
          return !file || hash !== schemaHash(file.sql);
        });
        if (changed.length) {
          throw new DatabaseVersionError(
            `${this.path} was created by a different pi-kit version (migrations ${changed.map(([name]) => name).join(', ')}). The database was retained. Open it with the matching app version or restore a compatible backup; recreating it would lose metadata.`,
          );
        }
        const added: string[] = [];
        for (const file of files) {
          if (recorded.has(file.name)) continue;
          this.db.exec(file.sql);
          this.db
            .prepare('INSERT INTO schema_migrations (name, applied_at, sha256) VALUES (?, ?, ?)')
            .run(file.name, Date.now(), schemaHash(file.sql));
          added.push(file.name);
        }
        return added;
      })
      .immediate();
    for (const name of applied) this.logger.log(`Applied migration ${name}`);
    this.logger.log(`Database ready at ${this.path} (${this.protection.state})`);
  }
}

/** `SQLITE_NOTADB` is excluded: a wrong key reports it too. */
function isCorruption(error: unknown): boolean {
  return error instanceof Database.SqliteError && error.code.startsWith('SQLITE_CORRUPT');
}

/** The hash a migration is recorded with: its SQL without `--` comments and with spacing collapsed, so editing a comment changes nothing. */
export function schemaHash(sql: string): string {
  const text = sql
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(text).digest('hex');
}
