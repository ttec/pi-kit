import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { InstanceIdSchema } from '@pi-kit/protocol';
import { DatabaseService, DB_FILE, BG_DB_FILE } from './database.service';
import { assertNoPendingDatabaseTransition, isPlainDatabase, useKey } from './encryption';
import { workJson } from './work-deliveries.schema';
import { fileIdentity, openWorkWitness, workEnrollmentSchema, type WorkWitness } from './work-delivery-witness';

const evidenceTables = [
  'work_delivery_enrollment',
  'work_delivery_continuity',
  'work_deliveries',
  'work_sender_intents',
  'work_delivery_attempts',
  'work_delivery_confirmations',
] as const;

function assertNoExternalEvidence(path: string): void {
  if (readdirSync(dirname(path)).some((entry) => entry.toLowerCase().startsWith(basename(path).toLowerCase())))
    throw new Error('Prior witness evidence exists. Setup cannot repair or replace it.');
}

function assertNoStoredEvidence(db: Database.Database, preflight = false): void {
  for (const table of evidenceTables) {
    if (preflight && !db.prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type = 'table'").get(table)) continue;
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
      throw new Error('Prior delivery or enrollment evidence exists. Setup cannot repair or resume it.');
  }
}

function owner(db: Database.Database): string {
  const row = db.prepare('SELECT instance_id FROM instance_identity WHERE singleton = 1').get() as
    { instance_id: string } | undefined;
  if (!row)
    throw new Error('An established instance owner is required. Start the normal installation first, then stop it.');
  return InstanceIdSchema.parse(row.instance_id);
}

function assertStopped(scope: string): void {
  const discovery = join(scope, 'service.json');
  if (!existsSync(discovery)) return;
  const value = JSON.parse(readFileSync(discovery, 'utf8')) as { pid?: unknown };
  if (!Number.isInteger(value.pid) || Number(value.pid) <= 0)
    throw new Error('The existing host state cannot be verified.');
  try {
    process.kill(Number(value.pid), 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw new Error('Stop the app and background host before setup.', { cause: error });
  }
  throw new Error('Stop the app and background host before setup.');
}

/** This snapshot retains the existing key privately; it is never a serialized attestation or remote capability. */
class WorkEnrollmentProfile {
  readonly attestation: string;
  private readonly witnessPath: string;
  readonly #key: string | undefined;

  constructor(
    readonly scope: string,
    readonly ownerInstanceId: string,
    private readonly receiptIdentity: string,
    key: string | undefined,
  ) {
    this.#key = key;
    this.attestation = `I confirm first use of durable work delivery for ${ownerInstanceId}`;
    this.witnessPath = `${scope}.work-delivery-witness.sqlite`;
  }

  /** Called only by the standalone local terminal command after its exact interactive attestation. */
  enroll(typed: string): void {
    if (typed !== this.attestation)
      throw new Error('The exact first-use attestation is required. Nothing was enrolled.');
    const path = join(this.scope, DB_FILE);
    this.assertOriginal(path);
    const database = new DatabaseService(
      { dataDir: this.scope },
      { key: this.#key },
      {
        fileIdentity: this.receiptIdentity,
        ownerInstanceId: this.ownerInstanceId,
        protection: this.#key ? 'encrypted' : 'plain',
      },
    );
    try {
      if (database.db.pragma('locking_mode = EXCLUSIVE', { simple: true }) !== 'exclusive')
        throw new Error('Exclusive profile access is required.');
      const witness: WorkWitness = {
        version: 1,
        scope: this.scope,
        ownerInstanceId: this.ownerInstanceId,
        registerId: randomUUID(),
        witnessId: randomUUID(),
        revision: 0,
        token: randomUUID(),
      };
      const enrollment = workEnrollmentSchema.parse({
        state: 'pending',
        attestationVersion: 1,
        attestedAt: new Date().toISOString(),
        witness,
      });
      database.durable(() =>
        database.db
          .transaction(() => {
            this.assertOriginal(path);
            if (owner(database.db) !== this.ownerInstanceId) throw new Error('The original owner changed.');
            assertNoStoredEvidence(database.db);
            assertNoExternalEvidence(this.witnessPath);
            // This first write obtains the retained SQLite EXCLUSIVE lock before the admission commit.
            database.db.prepare('INSERT INTO work_delivery_enrollment VALUES (1, ?)').run(workJson(enrollment));
          })
          .immediate(),
      );

      // No-overwrite reservation only. The pending main record is already durable; every partial file is retained.
      assertNoExternalEvidence(this.witnessPath);
      closeSync(openSync(this.witnessPath, 'wx', 0o600));
      const witnessIdentity = fileIdentity(this.witnessPath);
      const external = openWorkWitness(this.witnessPath);
      try {
        external
          .transaction(() => {
            external.exec(
              'CREATE TABLE continuity (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), record_json TEXT NOT NULL)',
            );
            external.prepare('INSERT INTO continuity VALUES (1, ?)').run(workJson(witness));
          })
          .immediate();
      } finally {
        external.close();
      }

      if (fileIdentity(this.witnessPath) !== witnessIdentity) throw new Error('Witness identity changed.');
      const verified = openWorkWitness(this.witnessPath);
      try {
        const assertPublished = () => {
          if (fileIdentity(this.witnessPath) !== witnessIdentity) throw new Error('Witness identity changed.');
          const row = verified.prepare('SELECT record_json FROM continuity WHERE singleton = 1').get() as
            { record_json: string } | undefined;
          if (row?.record_json !== workJson(witness))
            throw new Error('Initial witness publication cannot be verified.');
        };
        assertPublished();
        database.durable(() =>
          database.db
            .transaction(() => {
              this.assertOriginal(path);
              if (owner(database.db) !== this.ownerInstanceId) throw new Error('The original owner changed.');
              const pending = database.db
                .prepare('SELECT record_json FROM work_delivery_enrollment WHERE singleton = 1')
                .get() as { record_json: string } | undefined;
              if (pending?.record_json !== workJson(enrollment)) throw new Error('The admitted enrollment changed.');
              for (const table of evidenceTables.filter((table) => table !== 'work_delivery_enrollment'))
                if (database.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
                  throw new Error('Prior delivery evidence exists.');
              assertPublished();
              database.db.prepare('INSERT INTO work_delivery_continuity VALUES (1, ?)').run(workJson(witness));
              database.db
                .prepare('UPDATE work_delivery_enrollment SET record_json = ? WHERE singleton = 1')
                .run(workJson({ ...enrollment, state: 'ready' }));
            })
            .immediate(),
        );
      } finally {
        verified.close();
      }
    } finally {
      database.onApplicationShutdown();
    }
  }

  private assertOriginal(path: string): void {
    if (
      realpathSync(this.scope) !== this.scope ||
      fileIdentity(path) !== this.receiptIdentity ||
      isPlainDatabase(path) === !!this.#key
    )
      throw new Error('The original profile or protection changed.');
    assertNoPendingDatabaseTransition(path);
    assertNoPendingDatabaseTransition(join(this.scope, BG_DB_FILE));
    assertStopped(this.scope);
  }
}

/** Existing-only, read-only inspection; loadExistingKey must only read the existing protection authority. */
export async function inspectWorkDeliveryProfile(
  profile: string,
  loadExistingKey: () => Promise<string | undefined>,
): Promise<WorkEnrollmentProfile> {
  if (!profile || !isAbsolute(profile)) throw new Error('An explicit absolute existing profile path is required.');
  const scope = realpathSync(profile);
  const path = join(scope, DB_FILE);
  const identity = fileIdentity(path);
  assertNoPendingDatabaseTransition(path);
  assertNoPendingDatabaseTransition(join(scope, BG_DB_FILE));
  assertStopped(scope);
  assertNoExternalEvidence(`${scope}.work-delivery-witness.sqlite`);
  const key = isPlainDatabase(path) ? undefined : await loadExistingKey();
  if (!isPlainDatabase(path) && !key) throw new Error('The original database key is required.');
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    if (key) useKey(db, key);
    const ownerId = owner(db);
    assertNoStoredEvidence(db, true);
    if (fileIdentity(path) !== identity) throw new Error('The original profile changed.');
    return new WorkEnrollmentProfile(scope, ownerId, identity, key);
  } finally {
    db.close();
  }
}
