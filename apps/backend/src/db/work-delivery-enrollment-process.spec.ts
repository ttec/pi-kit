import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { workDeliveryFixture } from './work-deliveries.fixture';
import { inspectWorkDeliveryProfile } from './work-delivery-enrollment';
import { newDatabaseKey } from './encryption';

function processFixture(protection: 'plain' | 'encrypted' = 'plain') {
  const f = workDeliveryFixture(false);
  const key = protection === 'encrypted' ? newDatabaseKey() : undefined;
  if (key) f.encrypt(key);
  const workspace = resolve(__dirname, '../../../..');
  const output = join(f.root, 'enrollment.cjs');
  buildSync({
    entryPoints: [join(__dirname, 'work-delivery-enrollment-process.fixture.ts')],
    outfile: output,
    bundle: true,
    platform: 'node',
    packages: 'external',
    alias: { '@pi-kit/protocol': join(workspace, 'libs/shared/protocol/src/index.ts') },
    tsconfig: join(workspace, 'apps/backend/tsconfig.app.json'),
  });
  cpSync(join(__dirname, 'migrations'), join(f.root, 'migrations'), { recursive: true });
  f.close();
  const env = { ...process.env, NODE_PATH: join(workspace, 'node_modules'), T17_SYNTHETIC_DB_KEY: key ?? '' };
  const args = (phase: string) => [output, f.dataDir, phase, f.root];
  const run = (phase: string) => spawnSync(process.execPath, args(phase), { env, encoding: 'utf8', timeout: 30_000 });
  return { f, env, args, run, key };
}

describe('initial enrollment publication in real processes', () => {
  it('allows one initial admission when two actual setup processes start together', async () => {
    const { f, args, env } = processFixture();
    const run = () =>
      new Promise<{ code: number | null; stderr: string }>((resolveExit, reject) => {
        const child = spawn(process.execPath, args('setup'), { env, stdio: 'pipe', timeout: 30_000 });
        let stderr = '';
        child.stdout.resume();
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.once('error', reject);
        child.once('close', (code) => resolveExit({ code, stderr }));
      });
    const results = await Promise.all([run(), run()]);
    expect(results.map(({ code }) => code).sort(), JSON.stringify(results)).toEqual([0, 2]);
    f.open();
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_enrollment').get()).toEqual({ n: 1 });
    expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef).found).toBe(false);
  });
  it.each(['plain', 'encrypted'] as const)(
    'retains actual exclusive %s WAL access through both commits against a reader/writer and another setup process',
    async (protection) => {
      const { f, args, env, run } = processFixture(protection);
      const child = spawn(process.execPath, args('lock'), { env, stdio: 'pipe', timeout: 30_000 });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      const exit = new Promise<number | null>((resolveExit, reject) => {
        child.once('error', reject);
        child.once('exit', resolveExit);
      });
      try {
        for (const phase of ['pending', 'ready']) {
          await expect.poll(() => existsSync(join(f.root, `${phase}.reached`)), { timeout: 10_000 }).toBe(true);
          const probe = run('probe');
          expect(probe.status, probe.stderr).toBe(0);
          expect(JSON.parse(probe.stdout)).toEqual(['SQLITE_BUSY', 'SQLITE_BUSY']);
          if (phase === 'pending') {
            const competing = run('setup');
            expect(competing.status, competing.stdout).toBe(2);
          }
          writeFileSync(join(f.root, `${phase}.release`), 'release');
        }
        expect(await exit, stderr).toBe(0);
        f.open();
        expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef).found).toBe(false);
        expect(f.database.db.prepare("SELECT 1 FROM settings WHERE key = 'competing-write'").get()).toBeUndefined();
      } finally {
        writeFileSync(join(f.root, 'pending.release'), 'release');
        writeFileSync(join(f.root, 'ready.release'), 'release');
        await exit;
      }
    },
  );

  it('allows only a new deliberate attestation after an exit before admission left no enrollment evidence', async () => {
    const { f, run } = processFixture();
    expect(run('beforePending').status).toBe(91);
    f.open();
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_enrollment').get()).toEqual({ n: 0 });
    expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
    f.close();
    const fresh = await inspectWorkDeliveryProfile(f.dataDir, async () => undefined);
    fresh.enroll(fresh.attestation);
    f.open();
    expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef).found).toBe(false);
  });

  it.each(
    [
      'afterPending',
      'afterReserve',
      'beforeWitnessCommit',
      'afterWitness',
      'beforeReady',
      'lostAck',
      'corruptWitness',
    ].flatMap((phase) => (['plain', 'encrypted'] as const).map((protection) => [phase, protection] as const)),
  )(
    'retains interruption evidence at %s on %s storage and never resumes or overwrites setup',
    async (phase, protection) => {
      const { f, run, key } = processFixture(protection);
      const exited = run(phase);
      expect(exited.error, exited.stderr).toBeUndefined();
      expect(exited.status, exited.stderr).toBe(phase === 'corruptWitness' ? 2 : 91);
      f.open();
      const enrollment = f.database.db.prepare('SELECT record_json FROM work_delivery_enrollment').get() as {
        record_json: string;
      };
      expect(JSON.parse(enrollment.record_json).state).toBe(phase === 'lostAck' ? 'ready' : 'pending');
      if (phase === 'lostAck')
        expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef).found).toBe(false);
      else
        expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
      f.close();
      await expect(inspectWorkDeliveryProfile(f.dataDir, async () => key)).rejects.toThrow('evidence');
    },
  );
});
