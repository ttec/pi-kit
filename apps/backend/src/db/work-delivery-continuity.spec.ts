import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { DatabaseService } from './database.service';
import { encryptDatabaseFile, newDatabaseKey } from './encryption';
import { workDeliveryFixture } from './work-deliveries.fixture';
import Database from 'better-sqlite3-multiple-ciphers';

describe('independent work register continuity', () => {
  it.each(['intake', 'claim'] as const)(
    'serializes real competing process %s transactions without extra receipts or attempts',
    async (phase) => {
      const f = workDeliveryFixture();
      if (phase === 'claim') {
        f.repository.receive(f.envelope);
        f.repository.queue(f.envelope.requestId, 0);
        f.repository.bindPrepared(f.envelope.requestId, {
          text: 'prepared',
          images: f.envelope.images,
          options: f.envelope.options,
        });
      }
      const workspace = resolve(__dirname, '../../../..');
      const output = join(f.root, 'competing.cjs');
      buildSync({
        entryPoints: [join(__dirname, 'work-deliveries-crash.fixture.ts')],
        outfile: output,
        bundle: true,
        platform: 'node',
        packages: 'external',
        alias: { '@pi-kit/protocol': join(workspace, 'libs/shared/protocol/src/index.ts') },
        tsconfig: join(workspace, 'apps/backend/tsconfig.app.json'),
      });
      cpSync(join(__dirname, 'migrations'), join(f.root, 'migrations'), { recursive: true });
      f.close();
      const run = () =>
        new Promise<number | null>((resolveExit, reject) => {
          const child = spawn(
            process.execPath,
            [output, f.dataDir, phase === 'claim' ? 'claim' : 'afterCommit', JSON.stringify(f.envelope)],
            { timeout: 30_000, stdio: 'ignore', env: { ...process.env, NODE_PATH: join(workspace, 'node_modules') } },
          );
          child.once('error', reject);
          child.once('exit', resolveExit);
        });
      const exits = await Promise.all([run(), run()]);
      expect(exits.sort()).toEqual(phase === 'claim' ? [92, 93] : [92, 92]);
      f.open();
      expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_deliveries').get()).toEqual({ n: 1 });
      expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({
        n: phase === 'claim' ? 1 : 0,
      });
      f.repository.recover();
      expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toMatchObject({
        found: true,
        delivery: { status: 'unknown' },
      });
    },
  );

  it.each(['beforeWitness', 'afterWitness', 'afterCommit'] as const)(
    'retains the actual repository crash boundary %s across a child-process exit',
    (boundary) => {
      const f = workDeliveryFixture();
      const workspace = resolve(__dirname, '../../../..');
      const output = join(f.root, 'crash.cjs');
      buildSync({
        entryPoints: [join(__dirname, 'work-deliveries-crash.fixture.ts')],
        outfile: output,
        bundle: true,
        platform: 'node',
        packages: 'external',
        alias: { '@pi-kit/protocol': join(workspace, 'libs/shared/protocol/src/index.ts') },
        tsconfig: join(workspace, 'apps/backend/tsconfig.app.json'),
      });
      cpSync(join(__dirname, 'migrations'), join(f.root, 'migrations'), { recursive: true });
      f.close();
      const exited = spawnSync(process.execPath, [output, f.dataDir, boundary, JSON.stringify(f.envelope)], {
        timeout: 30_000,
        encoding: 'utf8',
        env: { ...process.env, NODE_PATH: join(workspace, 'node_modules') },
      });
      expect(exited.error, exited.stderr).toBeUndefined();
      expect(exited.status, exited.stderr).toBe(boundary === 'afterCommit' ? 92 : 91);
      f.open();
      if (boundary === 'afterWitness') {
        expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
        expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_deliveries').get()).toEqual({ n: 0 });
      } else {
        const status = f.repository.status(f.envelope.requestId, f.envelope.threadRef);
        expect(status.found).toBe(boundary === 'afterCommit');
        if (boundary === 'afterCommit')
          expect(f.repository.receive(f.envelope)).toEqual(status.found && status.delivery);
      }
    },
  );

  it('keeps a durable PERSIST journal and reselects its connection-local policy on reopen', () => {
    const f = workDeliveryFixture();
    f.repository.receive(f.envelope);
    expect(existsSync(`${f.continuity.path}-journal`)).toBe(true);
    const header = readFileSync(`${f.continuity.path}-journal`).subarray(0, 28);
    expect(header.every((byte) => byte === 0)).toBe(true);
    f.reopen();
    expect(f.repository.receive(f.envelope)).toMatchObject({ receipt: 'confirmed' });
  });

  it('preserves matching continuity through the actual plaintext-to-encrypted replacement', () => {
    const f = workDeliveryFixture();
    const receipt = f.repository.receive(f.envelope);
    f.encrypt(newDatabaseKey());
    expect(f.database.protection.state).toBe('encrypted');
    expect(f.repository.receive(f.envelope)).toEqual(receipt);
    f.reopen();
    expect(f.repository.receive(f.envelope)).toEqual(receipt);
  });

  it('allows the actual content-preserving conversion rollback only when the pair still matches', () => {
    const f = workDeliveryFixture();
    const receipt = f.repository.receive(f.envelope);
    f.close();
    const conversion = encryptDatabaseFile(f.database.path, newDatabaseKey());
    conversion.restoreOriginal();
    f.open();
    expect(f.repository.receive(f.envelope)).toEqual(receipt);
  });

  it.each(['.plaintext', '.encrypted', '.encrypting', '.decrypting'])(
    'retains and refuses a pending %s protection transition before intake',
    async (suffix) => {
      const f = workDeliveryFixture();
      f.repository.receive(f.envelope);
      f.close();
      writeFileSync(`${f.database.path}${suffix}`, 'retained transition evidence');
      await expect(DatabaseService.create({ dataDir: f.dataDir }, undefined, false)).rejects.toThrow(
        'interrupted database protection transition',
      );
      expect(readFileSync(`${f.database.path}${suffix}`, 'utf8')).toBe('retained transition evidence');
    },
  );

  it('quarantines database loss/recreation while retaining the independent witness', () => {
    const f = workDeliveryFixture();
    f.repository.receive(f.envelope);
    f.close();
    rmSync(f.database.path);
    f.open();
    expect(() => f.repository.receive(f.envelope)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.queued()).toThrow('REGISTER_UNAVAILABLE');
  });

  it('blocks replay after a database image from before the delivery migration is restored', () => {
    const f = workDeliveryFixture();
    const backup = f.backup();
    // Construct the exact pre-feature schema in the closed backup; the ordinary migrator then upgrades it on reopen.
    const older = new Database(backup);
    for (const table of [
      'work_delivery_confirmations',
      'work_delivery_attempts',
      'work_sender_intents',
      'work_deliveries',
      'work_delivery_continuity',
      'work_delivery_enrollment',
    ])
      older.exec(`DROP TABLE ${table}`);
    older.prepare('DELETE FROM schema_migrations WHERE name = ?').run('0011_work_deliveries.sql');
    older.close();
    f.repository.receive(f.envelope);
    f.repository.queue(f.envelope.requestId, 0);
    f.repository.bindPrepared(f.envelope.requestId, {
      text: 'prepared',
      images: f.envelope.images,
      options: f.envelope.options,
    });
    f.repository.enterSdk(f.repository.claim(f.envelope.requestId, 1));
    f.restore(backup);
    expect(() => f.repository.receive(f.envelope)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_deliveries').get()).toEqual({ n: 0 });
  });
});
