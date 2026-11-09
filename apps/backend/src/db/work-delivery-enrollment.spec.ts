import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { workDeliveryFixture } from './work-deliveries.fixture';
import { isPlainDatabase, newDatabaseKey } from './encryption';
import { DatabaseService } from './database.service';
import Database from 'better-sqlite3-multiple-ciphers';
import { inspectWorkDeliveryProfile } from './work-delivery-enrollment';

describe('deliberate existing-owner enrollment', () => {
  it('rejects a replaced existing file before constructor migration can modify it', async () => {
    const f = workDeliveryFixture(false);
    const olderPath = f.backup();
    const older = new Database(olderPath);
    for (const table of [
      'work_delivery_enrollment',
      'work_delivery_continuity',
      'work_deliveries',
      'work_sender_intents',
      'work_delivery_attempts',
      'work_delivery_confirmations',
    ])
      older.exec(`DROP TABLE ${table}`);
    older.prepare('DELETE FROM schema_migrations WHERE name = ?').run('0011_work_deliveries.sql');
    older.close();
    const originalBytes = readFileSync(olderPath);
    f.close();
    const profile = await inspectWorkDeliveryProfile(f.dataDir, async () => undefined);
    const prototype = DatabaseService.prototype as unknown as { open: (...args: unknown[]) => Database.Database };
    const open = prototype.open;
    const replacement = vi.spyOn(prototype, 'open').mockImplementation(function (this: DatabaseService, ...args) {
      renameSync(f.database.path, join(f.root, 'retained-original.sqlite'));
      copyFileSync(olderPath, f.database.path);
      return open.apply(this, args);
    });
    try {
      expect(() => profile.enroll(profile.attestation)).toThrow();
      expect(readFileSync(f.database.path)).toEqual(originalBytes);
      const unchanged = new Database(f.database.path, { readonly: true, fileMustExist: true });
      try {
        expect(
          unchanged.prepare("SELECT 1 FROM schema_migrations WHERE name = '0011_work_deliveries.sql'").get(),
        ).toBeUndefined();
      } finally {
        unchanged.close();
      }
    } finally {
      replacement.mockRestore();
    }
  });

  it.each(['plain loss', 'encrypted loss', 'protection replacement'] as const)(
    'never recreates or converts a file changed at the actual open boundary: %s',
    async (change) => {
      const f = workDeliveryFixture(false);
      const plain = f.backup();
      const key = change === 'plain loss' ? undefined : newDatabaseKey();
      if (key) f.encrypt(key);
      f.close();
      const profile = await inspectWorkDeliveryProfile(f.dataDir, async () => key);
      const retained = join(f.root, 'retained-original.sqlite');
      const prototype = DatabaseService.prototype as unknown as { open: (...args: unknown[]) => Database.Database };
      const open = prototype.open;
      const replacement = vi.spyOn(prototype, 'open').mockImplementation(function (this: DatabaseService, ...args) {
        renameSync(f.database.path, retained);
        if (change === 'protection replacement') copyFileSync(plain, f.database.path);
        return open.apply(this, args);
      });
      try {
        expect(() => profile.enroll(profile.attestation)).toThrow();
        expect(existsSync(retained)).toBe(true);
        if (change === 'protection replacement') expect(isPlainDatabase(f.database.path)).toBe(true);
        else expect(existsSync(f.database.path)).toBe(false);
        expect(existsSync(f.continuity.path)).toBe(false);
      } finally {
        replacement.mockRestore();
      }
    },
  );
  it('refuses case-varied witness-family evidence and a live host before attestation', async () => {
    const f = workDeliveryFixture(false);
    f.close();
    const evidence = join(dirname(f.continuity.path), `${basename(f.continuity.path).toUpperCase()}-JOURNAL`);
    writeFileSync(evidence, 'retained evidence');
    await expect(inspectWorkDeliveryProfile(f.dataDir, async () => undefined)).rejects.toThrow('evidence');
    rmSync(evidence);
    writeFileSync(join(f.dataDir, 'service.json'), JSON.stringify({ pid: process.pid }));
    await expect(inspectWorkDeliveryProfile(f.dataDir, async () => undefined)).rejects.toThrow('Stop the app');
  });
  it.each([
    "INSERT INTO work_delivery_enrollment VALUES (1, '{}')",
    "INSERT INTO work_delivery_continuity VALUES (1, '{}')",
    "INSERT INTO work_deliveries (request_id, owner_instance_id, thread_id, intake_json, intake_hash, record_json, delivery_revision, tombstone) VALUES ('retained', 'owner', 'thread', '{}', 'hash', '{}', 0, 1)",
    "INSERT INTO work_sender_intents VALUES ('retained', '{}', '{}', NULL, NULL, 0)",
    "INSERT INTO work_delivery_attempts (attempt_id, request_id, claim_id, artifact_hash, state) VALUES ('attempt', 'retained', 'claim', 'hash', 'unknown')",
    "INSERT INTO work_delivery_confirmations VALUES ('retained', '{}', NULL, NULL)",
  ])('refuses any surviving stored evidence, including malformed/orphaned rows: %s', async (sql) => {
    const f = workDeliveryFixture(false);
    f.database.db.exec(sql);
    f.close();
    await expect(inspectWorkDeliveryProfile(f.dataDir, async () => undefined)).rejects.toThrow('evidence');
    expect(existsSync(f.continuity.path)).toBe(false);
  });

  it.each(['owner', 'confirmation', 'witness'] as const)(
    'rechecks %s changes between attestation preflight and write admission',
    async (change) => {
      const f = workDeliveryFixture(false);
      f.close();
      const profile = await inspectWorkDeliveryProfile(f.dataDir, async () => undefined);
      f.open();
      if (change === 'owner') f.database.db.prepare('UPDATE instance_identity SET instance_id = ?').run(randomUUID());
      if (change === 'confirmation')
        f.database.db.exec("INSERT INTO work_delivery_confirmations VALUES ('retained', '{}', NULL, NULL)");
      f.close();
      if (change === 'witness') writeFileSync(f.continuity.path, 'retained evidence');
      expect(() => profile.enroll(profile.attestation)).toThrow(change === 'owner' ? 'owner changed' : 'evidence');
      f.open();
      expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_enrollment').get()).toEqual({ n: 0 });
    },
  );

  it.each(['mainRollback', 'witnessLoss', 'enrollmentLoss'] as const)(
    'refuses setup and normal capability after one-sided %s',
    async (change) => {
      const f = workDeliveryFixture(false);
      const before = f.backup();
      f.close();
      const profile = await inspectWorkDeliveryProfile(f.dataDir, async () => undefined);
      profile.enroll(profile.attestation);
      if (change === 'mainRollback') f.restore(before);
      else {
        if (change === 'witnessLoss')
          for (const suffix of ['', '-journal', '-wal', '-shm'])
            rmSync(`${f.continuity.path}${suffix}`, { force: true });
        f.open();
        if (change === 'enrollmentLoss') f.database.db.exec('DELETE FROM work_delivery_enrollment');
      }
      expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
      f.close();
      await expect(inspectWorkDeliveryProfile(f.dataDir, async () => undefined)).rejects.toThrow('evidence');
    },
  );

  it.each(['plain', 'encrypted'] as const)(
    'preserves an existing %s owner and legacy data through ready publication',
    async (protection) => {
      const f = workDeliveryFixture(false);
      const key = protection === 'encrypted' ? newDatabaseKey() : undefined;
      if (key) f.encrypt(key);
      f.database.db.prepare('INSERT INTO settings VALUES (?, ?)').run('legacy', '{"keep":true}');
      f.close();
      const readKey = vi.fn(async () => key);
      const profile = await inspectWorkDeliveryProfile(f.dataDir, readKey);
      expect(profile.ownerInstanceId).toBe(f.envelope.threadRef.instanceId);
      if (key) expect(JSON.stringify(profile)).not.toContain(key);
      expect(() => profile.enroll('yes')).toThrow('attestation');
      expect(existsSync(f.continuity.path)).toBe(false);
      profile.enroll(profile.attestation);
      expect(() => profile.enroll(profile.attestation)).toThrow('evidence');
      expect(readKey).toHaveBeenCalledTimes(key ? 1 : 0);
      f.open();
      expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef).found).toBe(false);
      expect(f.database.db.prepare("SELECT value_json FROM settings WHERE key = 'legacy'").get()).toEqual({
        value_json: '{"keep":true}',
      });
      expect(f.database.protection.state).toBe(protection);
      f.close();
      await expect(inspectWorkDeliveryProfile(f.dataDir, readKey)).rejects.toThrow('evidence');
    },
  );

  it('requires the original key without creating an owner or witness', async () => {
    const f = workDeliveryFixture(false);
    f.encrypt(newDatabaseKey());
    f.close();
    await expect(inspectWorkDeliveryProfile(f.dataDir, async () => undefined)).rejects.toThrow('key');
    await expect(inspectWorkDeliveryProfile(f.dataDir, async () => newDatabaseKey())).rejects.toThrow();
    expect(existsSync(f.continuity.path)).toBe(false);
  });

  it.each(['', '-wal', '-shm', '-journal', '.partial', '.backup'])(
    'refuses surviving external evidence %s without overwriting it',
    async (suffix) => {
      const f = workDeliveryFixture(false);
      f.close();
      writeFileSync(`${f.continuity.path}${suffix}`, 'retained evidence');
      await expect(inspectWorkDeliveryProfile(f.dataDir, async () => undefined)).rejects.toThrow('evidence');
    },
  );

  it('does not create a missing profile or accept environment-only profile selection', async () => {
    const f = workDeliveryFixture(false);
    const missing = join(f.root, 'not-created');
    await expect(inspectWorkDeliveryProfile(missing, async () => undefined)).rejects.toThrow();
    expect(existsSync(missing)).toBe(false);
    await expect(inspectWorkDeliveryProfile('', async () => undefined)).rejects.toThrow('absolute');
  });
});
