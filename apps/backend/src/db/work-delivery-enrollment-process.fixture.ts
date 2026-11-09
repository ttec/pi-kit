import { createRequire } from 'node:module';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { DatabaseService } from './database.service';
import { inspectWorkDeliveryProfile } from './work-delivery-enrollment';
import { useKey } from './encryption';

// Synthetic process fault/probe harness only. No production enrollment flag or checkpoint callback exists.
const [profile, phase, barrier] = process.argv.slice(2);
const witnessPath = `${profile}.work-delivery-witness.sqlite`;
const key = process.env['T17_SYNTHETIC_DB_KEY'];
const waitFor = (name: string) => {
  writeFileSync(join(barrier, `${name}.reached`), 'reached');
  const deadline = Date.now() + 20_000;
  while (!existsSync(join(barrier, `${name}.release`))) {
    if (Date.now() > deadline) throw new Error('Synthetic barrier timed out.');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
};

async function main(): Promise<void> {
  if (phase === 'probe') {
    const db = new Database(join(profile, 'pi-kit.sqlite'), { fileMustExist: true });
    if (key) useKey(db, key);
    db.pragma('busy_timeout = 100');
    const results: string[] = [];
    for (const sql of ['SELECT * FROM instance_identity', "INSERT INTO settings VALUES ('competing-write', 'true')"]) {
      try {
        db.prepare(sql).all();
        results.push('accessible');
      } catch (error) {
        results.push((error as { code: string }).code);
      }
    }
    db.close();
    process.stdout.write(JSON.stringify(results));
    return;
  }
  const preflight = await inspectWorkDeliveryProfile(profile, async () => key);
  const durable = DatabaseService.prototype.durable;
  let commits = 0;
  DatabaseService.prototype.durable = function <T>(write: () => T): T {
    if (phase === 'beforePending' && commits === 0) {
      this.db.function('terminate_setup_test', () => process.exit(91));
      this.db.exec(
        'CREATE TEMP TRIGGER terminate_setup BEFORE INSERT ON work_delivery_enrollment BEGIN SELECT terminate_setup_test(); END',
      );
    }
    const result = durable.call(this, write) as T;
    commits++;
    if (phase === 'lock') waitFor(commits === 1 ? 'pending' : 'ready');
    if ((phase === 'afterPending' && commits === 1) || (phase === 'lostAck' && commits === 2)) process.exit(91);
    return result;
  };
  const fs = createRequire(__filename)('node:fs') as typeof import('node:fs');
  const open = fs.openSync;
  fs.openSync = (path, flags, mode) => {
    const fd = open(path, flags, mode);
    if (phase === 'afterReserve' && path === witnessPath && flags === 'wx') process.exit(91);
    return fd;
  };
  const exec = Database.prototype.exec;
  Database.prototype.exec = function (sql: string) {
    const result = exec.call(this, sql);
    if (this.name === witnessPath && phase === 'beforeWitnessCommit' && sql.startsWith('CREATE TABLE continuity')) {
      this.function('terminate_setup_test', () => process.exit(91));
      exec.call(
        this,
        'CREATE TEMP TRIGGER terminate_setup AFTER INSERT ON continuity BEGIN SELECT terminate_setup_test(); END',
      );
    }
    return result;
  };
  const close = Database.prototype.close;
  let witnessCloses = 0;
  Database.prototype.close = function () {
    const result = close.call(this);
    if (this.name === witnessPath && ++witnessCloses === 1) {
      if (phase === 'afterWitness') process.exit(91);
      if (phase === 'corruptWitness') writeFileSync(witnessPath, 'synthetic damaged publication');
    }
    return result;
  };
  if (phase === 'beforeReady') {
    DatabaseService.prototype.durable = function <T>(write: () => T): T {
      if (++commits === 2) {
        this.db.function('terminate_setup_test', () => process.exit(91));
        this.db.exec(
          'CREATE TEMP TRIGGER terminate_setup BEFORE UPDATE ON work_delivery_enrollment BEGIN SELECT terminate_setup_test(); END',
        );
      }
      return durable.call(this, write) as T;
    };
  }
  preflight.enroll(preflight.attestation);
}
void main().then(
  () => process.exit(0),
  (error: Error) => {
    process.stderr.write(error.message);
    process.exit(2);
  },
);
