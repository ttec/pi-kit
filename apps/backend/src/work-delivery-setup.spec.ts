import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, buildSync } from 'esbuild';
import * as pty from 'node-pty';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workDeliveryFixture } from './db/work-deliveries.fixture';
import { newDatabaseKey } from './db/encryption';

const workspace = resolve(__dirname, '../../..');
let staged: string;
let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pk-work-setup-cli-'));
  staged = join(root, 'backend');
  mkdirSync(staged);
  if (process.env['T17_BUILT_SETUP'] === '1') {
    const stage = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'const {stageBackendEntrypoints}=await import(process.argv[1]);stageBackendEntrypoints(process.argv[2],process.argv[3]);',
        pathToFileURL(join(workspace, 'scripts/backend-entrypoints.mjs')).href,
        join(workspace, 'dist/apps/backend'),
        staged,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    expect(stage.status, stage.stderr).toBe(0);
    cpSync(join(workspace, 'dist/apps/cli/pi-kit.cjs'), join(staged, 'pi-kit.cjs'));
  } else {
    const alias = Object.fromEntries(
      ['protocol', 'secret-store', 'service-host'].map((name) => [
        `@pi-kit/${name}`,
        join(workspace, `libs/shared/${name}/src/index.ts`),
      ]),
    );
    for (const [entry, file] of [
      ['apps/backend/src/work-delivery-setup.ts', 'work-delivery-setup.js'],
      ['apps/cli/src/main.ts', 'pi-kit.cjs'],
    ])
      buildSync({
        entryPoints: [join(workspace, entry)],
        outfile: join(staged, file),
        bundle: true,
        platform: 'node',
        alias,
        external: ['@napi-rs/keyring', 'keychain-store', 'better-sqlite3-multiple-ciphers'],
        tsconfig: join(workspace, 'apps/backend/tsconfig.app.json'),
      });
  }
  cpSync(join(__dirname, 'db/migrations'), join(staged, 'migrations'), { recursive: true });
  // Isolated native substitutes only: the real staged command still selects/executes the production stores.
  const fake = (name: string, source: string) => {
    const folder = join(staged, 'node_modules', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'index.js'), source);
  };
  fake(
    'keychain-store',
    String.raw`
    const fs = require('node:fs');
    const emit = name => fs.appendFileSync(process.env.T17_FAKE_AUDIT, name + '\n');
    const items = new Map();
    if (process.env.T17_FAKE_PRESENT) items.set(process.env.T17_FAKE_PRESENT, process.env.T17_FAKE_KEY);
    exports.openKeychainStore = () => ({
      get: async account => {
        emit('get ' + account);
        if (process.env.T17_FAKE_DENIED) throw Object.assign(new Error('Synthetic refusal'), {details: {osStatus: Number(process.env.T17_FAKE_DENIED)}});
        return items.get(account) ?? null;
      },
      status: async account => ({ status: items.has(account) ? 'exists' : 'missing' }),
      getOrCreate: async (account, key) => { emit('CREDENTIAL_CREATE ' + account); if (!items.has(account)) items.set(account, key); return items.get(account); },
      set: async (account, key) => { emit('CREDENTIAL_WRITE ' + account); items.set(account, key); },
    });
  `,
  );
  fake(
    '@napi-rs/keyring',
    String.raw`
    const fs = require('node:fs');
    exports.Entry = class {
      getPassword() { fs.appendFileSync(process.env.T17_FAKE_AUDIT, 'legacy get\n'); return process.env.T17_FAKE_KEY; }
    };
  `,
  );
});
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function environment(decoy: string, key = '') {
  return {
    ...process.env,
    NODE_PATH: join(workspace, 'node_modules'),
    PI_KIT_DATA_DIR: decoy,
    PI_KIT_DB_KEY: key,
    PI_KIT_SECRET_STORE: 'none',
    SSH_CONNECTION: '',
    SSH_TTY: '',
  } as Record<string, string>;
}

describe('actual offline command and packaged CLI dispatch', () => {
  it.each([
    { name: 'missing protected with stale legacy key', present: '', wrongKey: true },
    { name: 'missing unattended copy', present: 'pi-kit/db', unattended: true },
    { name: 'existing protected wrong key', present: 'pi-kit/db', wrongKey: true },
    { name: 'existing protected wrong attestation', present: 'pi-kit/db', prompt: true },
    { name: 'existing protected cancelled attestation', present: 'pi-kit/db', prompt: true, cancel: true },
    { name: 'existing unattended wrong attestation', present: 'unattended/pi-kit/db', unattended: true, prompt: true },
    { name: 'existing protected accepted attestation', present: 'pi-kit/db', prompt: true, confirm: true },
    {
      name: 'existing unattended accepted attestation',
      present: 'unattended/pi-kit/db',
      unattended: true,
      prompt: true,
      confirm: true,
    },
    { name: 'protected denied lookup', present: 'pi-kit/db', denied: '-25293' },
    { name: 'protected cancelled lookup', present: 'pi-kit/db', denied: '-128' },
    { name: 'unattended locked lookup', present: 'unattended/pi-kit/db', unattended: true, denied: '-25308' },
  ])('does not mutate credentials or registry for $name', async (scenario) => {
    const f = workDeliveryFixture(false);
    const key = newDatabaseKey();
    f.encrypt(key);
    f.close();
    const audit = join(f.root, 'native-audit.txt');
    const state = join(f.root, 'isolated-agent-state');
    const fakeKey = scenario.wrongKey ? newDatabaseKey() : key;
    const env = {
      ...environment(join(f.root, 'decoy')),
      PI_KIT_SECRET_STORE: scenario.unattended ? 'macos-unattended' : 'macos',
      PI_CODING_AGENT_DIR: state,
      T17_FAKE_PRESENT: scenario.present,
      T17_FAKE_KEY: fakeKey,
      T17_FAKE_AUDIT: audit,
      T17_FAKE_DENIED: scenario.denied ?? '',
    } as Record<string, string>;
    delete env['PI_KIT_DB_KEY'];
    delete env['NODE_OPTIONS'];
    const terminal = pty.spawn(
      process.execPath,
      [join(staged, 'pi-kit.cjs'), 'work-delivery-setup', '--profile', f.dataDir],
      { name: 'xterm-color', cols: 180, rows: 40, cwd: workspace, env },
    );
    let transcript = '';
    let prompted = false;
    terminal.onData((text) => {
      transcript += text;
      if (!prompted && transcript.includes('Type this exact line')) {
        prompted = true;
        terminal.write(
          scenario.cancel
            ? '\x03'
            : scenario.confirm
              ? `I confirm first use of durable work delivery for ${f.envelope.threadRef.instanceId}\r`
              : 'yes\r',
        );
      }
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      terminal.kill();
    }, 20_000);
    const exit = await new Promise<number>((resolveExit) => terminal.onExit(({ exitCode }) => resolveExit(exitCode)));
    clearTimeout(timer);
    expect(timedOut).toBe(false);
    if (scenario.cancel && process.platform === 'win32') expect([1, -1073741510], transcript).toContain(exit);
    else expect(exit, transcript).toBe(scenario.confirm ? 0 : 1);
    expect(prompted, transcript).toBe(scenario.prompt ?? false);
    expect(transcript).not.toContain(key);
    expect(transcript).not.toContain(fakeKey);
    expect(readFileSync(audit, 'utf8').trim().split('\n')).toEqual([
      `get ${scenario.unattended ? 'unattended/pi-kit/db' : 'pi-kit/db'}`,
    ]);
    expect(existsSync(join(state, 'pi-kit-keychain-accounts.jsonl'))).toBe(false);
    expect(existsSync(f.continuity.path)).toBe(scenario.confirm ?? false);
    f.open();
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_enrollment').get()).toEqual({
      n: scenario.confirm ? 1 : 0,
    });
  });

  it('refuses a store without an existing-only read instead of calling its ordinary get', async () => {
    const f = workDeliveryFixture(false);
    f.encrypt(newDatabaseKey());
    f.close();
    const entry = join(staged, 'missing-existing-capability.js');
    await build({
      entryPoints: [join(__dirname, 'work-delivery-setup.ts')],
      outfile: entry,
      bundle: true,
      platform: 'node',
      packages: 'external',
      alias: { '@pi-kit/protocol': join(workspace, 'libs/shared/protocol/src/index.ts') },
      tsconfig: join(workspace, 'apps/backend/tsconfig.app.json'),
      plugins: [
        {
          name: 'synthetic-store-without-existing-read',
          setup(build) {
            build.onLoad({ filter: /[/\\]secrets[/\\]security-config\.ts$/ }, () => ({
              contents: `export const startupSecretStore = () => ({ available: () => true, get: () => { throw new Error('Ordinary credential read must never run'); } });`,
              loader: 'ts',
            }));
          },
        },
      ],
    });
    const env = environment(join(f.root, 'decoy'));
    delete env['PI_KIT_DB_KEY'];
    const terminal = pty.spawn(process.execPath, [entry, '--profile', f.dataDir], {
      name: 'xterm-color',
      cols: 180,
      rows: 40,
      cwd: workspace,
      env,
    });
    let transcript = '';
    terminal.onData((text) => {
      transcript += text;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      terminal.kill();
    }, 20_000);
    const exit = await new Promise<number>((resolveExit) => terminal.onExit(({ exitCode }) => resolveExit(exitCode)));
    clearTimeout(timer);
    expect(timedOut).toBe(false);
    expect(exit, transcript).toBe(1);
    expect(transcript).toContain('existing-only credential read is unavailable');
    expect(transcript).not.toContain('Ordinary credential read must never run');
    expect(transcript).not.toContain('Type this exact line');
    expect(existsSync(f.continuity.path)).toBe(false);
  });

  it.each([[], ['--yes'], ['--profile', 'relative'], ['--profile', 'C:/unused', '--force']].map((args) => ({ args })))(
    'refuses incomplete or bypass arguments $args before any profile access',
    ({ args }) => {
      const f = workDeliveryFixture(false);
      const decoy = join(f.root, 'decoy');
      const result = spawnSync(process.execPath, [join(staged, 'pi-kit.cjs'), 'work-delivery-setup', ...args], {
        env: environment(decoy),
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain('Usage:');
      expect(existsSync(decoy)).toBe(false);
      expect(existsSync(f.continuity.path)).toBe(false);
    },
  );

  it('refuses piped attestation even with an exact profile and owner', () => {
    const f = workDeliveryFixture(false);
    f.close();
    const result = spawnSync(
      process.execPath,
      [join(staged, 'pi-kit.cjs'), 'work-delivery-setup', '--profile', f.dataDir],
      {
        env: environment(join(f.root, 'decoy')),
        input: `I confirm first use of durable work delivery for ${f.envelope.threadRef.instanceId}\n`,
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('local interactive terminal');
    expect(existsSync(f.continuity.path)).toBe(false);
  });

  it.each(['plain', 'encrypted', 'wrong attestation'] as const)(
    'uses real TTY attestation with the staged %s command and no default profile',
    async (protection) => {
      const f = workDeliveryFixture(false);
      const key = protection === 'encrypted' ? newDatabaseKey() : '';
      if (key) f.encrypt(key);
      f.close();
      const decoy = join(f.root, 'decoy');
      const terminal = pty.spawn(
        process.execPath,
        [join(staged, 'pi-kit.cjs'), 'work-delivery-setup', '--profile', f.dataDir],
        {
          name: 'xterm-color',
          cols: 180,
          rows: 40,
          cwd: workspace,
          env: environment(decoy, key),
        },
      );
      let transcript = '';
      let sent = false;
      terminal.onData((text) => {
        transcript += text;
        if (!sent && transcript.includes('Type this exact line')) {
          sent = true;
          terminal.write(
            protection === 'wrong attestation'
              ? 'yes\r'
              : `I confirm first use of durable work delivery for ${f.envelope.threadRef.instanceId}\r`,
          );
        }
      });
      const timer = setTimeout(() => terminal.kill(), 20_000);
      const exit = await new Promise<number>((resolveExit) => terminal.onExit(({ exitCode }) => resolveExit(exitCode)));
      clearTimeout(timer);
      expect(sent, transcript).toBe(true);
      expect(exit, transcript).toBe(protection === 'wrong attestation' ? 1 : 0);
      if (key) expect(transcript).not.toContain(key);
      expect(existsSync(decoy)).toBe(false);
      f.open();
      if (protection === 'wrong attestation') {
        expect(existsSync(f.continuity.path)).toBe(false);
        expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_enrollment').get()).toEqual({ n: 0 });
      } else {
        expect(transcript).toContain('Continuity setup completed');
        expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef).found).toBe(false);
      }
    },
  );
});
