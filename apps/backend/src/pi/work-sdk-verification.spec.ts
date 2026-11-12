import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterEach, expect, it } from 'vitest';
import { resolvePi } from './pi-resolution';
import { verifyWorkSdk } from './work-sdk-verification';

const require = createRequire(join(__dirname, 'work-sdk-verification.spec.ts'));
const buildDirectory = resolve(__dirname, '../../../backend-runtime');
const policy = require(join(buildDirectory, 'work-sdk-source-policy.json')) as {
  version: string;
  codingAgent: Record<string, string>;
  agentCore: Record<string, string>;
};
const { readBundleAttestation } = require(join(buildDirectory, 'work-sdk-build.cjs')) as {
  readBundleAttestation(directory: string): Record<string, string>;
};
const installed = resolve(__dirname, '../../../../node_modules/@earendil-works');
const workspace = resolve(installed, '../..');
const scratch: string[] = [];

function temporary() {
  const dir = mkdtempSync(join(tmpdir(), 'pk-sdk-attestation-'));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runNative(dir: string, contents: string, override?: string) {
  const child = join(dir, 'check.cjs');
  await build({
    stdin: { contents, resolveDir: __dirname },
    outfile: child,
    bundle: true,
    platform: 'node',
    packages: 'external',
  });
  const result = spawnSync(process.execPath, [child], {
    cwd: workspace,
    env: {
      PATH: process.env['PATH'],
      SystemRoot: process.env['SystemRoot'],
      TEMP: process.env['TEMP'],
      TMP: process.env['TMP'],
      HOME: dir,
      USERPROFILE: dir,
      NODE_PATH: join(workspace, 'node_modules'),
      PI_KIT_PI_DIR: override,
      PI_KIT_DATA_DIR: dir,
      PI_CODING_AGENT_DIR: dir,
      PI_OFFLINE: '1',
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(result.status, result.stdout + '\n' + result.stderr).toBe(0);
}

it('accepts the exact selected override but denies a matching manifest with changed source bytes', () => {
  const dir = temporary();
  const [codingAgent, agentCore] = ['pi-coding-agent', 'pi-agent-core'].map((name) =>
    join(dir, 'node_modules/@earendil-works', name),
  );
  for (const [target, name, files] of [
    [codingAgent, 'pi-coding-agent', policy.codingAgent],
    [agentCore, 'pi-agent-core', policy.agentCore],
  ] as const) {
    for (const file of ['package.json', ...Object.keys(files)]) {
      cpSync(join(installed, name, file), join(target, file));
    }
  }
  const selected = resolvePi({
    env: { PI_KIT_PI_DIR: codingAgent },
    agentDir: dir,
    bundledDir: join(installed, 'pi-coding-agent'),
    range: { min: policy.version, max: policy.version },
  });
  expect(selected.source).toBe('env');
  expect(verifyWorkSdk(selected)).toBe(true);
  writeFileSync(join(agentCore, 'dist/agent.js'), '// Changed despite the same package version.\n');
  expect(verifyWorkSdk(selected)).toBe(false);
});

it('loads an ordinary override with a shape-compatible core but denies its redirected metadata attestation', async () => {
  // Placing the isolated copy below the workspace lets its other SDK imports use the installed dependencies.
  const dir = mkdtempSync(join(workspace, '.t18-sdk-resolution-'));
  scratch.push(dir);
  const coding = join(dir, 'coding');
  const core = join(coding, 'node_modules/@earendil-works/pi-agent-core');
  cpSync(join(installed, 'pi-coding-agent/dist'), join(coding, 'dist'), { recursive: true });
  cpSync(join(installed, 'pi-coding-agent/package.json'), join(coding, 'package.json'));
  cpSync(join(installed, 'pi-coding-agent/node_modules'), join(coding, 'node_modules'), { recursive: true });
  for (const file of ['package.json', ...Object.keys(policy.agentCore)]) {
    cpSync(join(installed, 'pi-agent-core', file), join(core, 'decoy', file));
  }
  const manifest = JSON.parse(readFileSync(join(core, 'decoy/package.json'), 'utf8'));
  manifest.exports['.'].import = './other.js';
  manifest.exports['./package.json'] = './decoy/package.json';
  writeFileSync(join(core, 'package.json'), JSON.stringify(manifest));
  const realCore = pathToFileURL(join(installed, 'pi-agent-core/dist/index.js')).href;
  const methods = ['prompt', 'steer', 'followUp', 'runWithLifecycle', 'processEvents'];
  writeFileSync(
    join(core, 'other.js'),
    `export * from "${realCore}";
     import { Agent as Base } from "${realCore}";
     export class Agent extends Base {
       ${methods.map((method) => `${method}(...args) { return super.${method}(...args); }`).join('\n')}
     }`,
  );
  const sdk = join(coding, 'dist/core/sdk.js');
  const metadata = createRequire(sdk).resolve('@earendil-works/pi-agent-core/package.json');
  expect(dirname(metadata)).toBe(join(core, 'decoy'));

  await runNative(
    dir,
    `
    import assert from 'node:assert/strict';
    import { assertWorkDeliverySdkAvailable, loadPi } from './load-pi.ts';
    async function main() {
      assert.throws(assertWorkDeliverySdkAvailable, /does not support durable work delivery/);
      const ordinary = await loadPi();
      assert.equal(typeof ordinary.createAgentSession, 'function');
      assert.equal(ordinary.workDeliveryVerified, false);
      assert.throws(assertWorkDeliverySdkAvailable, /does not support durable work delivery/);
    }
    main().catch((error) => { console.error(error); process.exitCode = 1; });
  `,
    coding,
  );
});

it('observes the native import condition and denies a cached graph without a fresh import edge', async () => {
  const dir = temporary();
  const sdk = join(dir, 'sdk.mjs');
  const core = join(dir, 'node_modules/@earendil-works/pi-agent-core');
  mkdirSync(core, { recursive: true });
  const entry = join(core, 'esm.mjs');
  writeFileSync(sdk, 'export { route } from "@earendil-works/pi-agent-core";');
  writeFileSync(join(core, 'package.json'), JSON.stringify({ exports: { import: './esm.mjs', require: './cjs.cjs' } }));
  writeFileSync(entry, 'export const route = "esm";');
  writeFileSync(join(core, 'cjs.cjs'), 'exports.route = "cjs";');
  await runNative(
    dir,
    `
    import assert from 'node:assert/strict';
    import { observeWorkSdkImport } from './work-sdk-verification.ts';
    async function main() {
      const source = ${JSON.stringify({ kind: 'source', sdk, core: entry })};
      const load = () => import(${JSON.stringify(pathToFileURL(sdk).href)});
      const [first, unrelated] = await Promise.all([observeWorkSdkImport(source, load), import('node:path')]);
      assert.equal(first.module.route, 'esm');
      assert.equal(first.verified, true);
      assert.equal(typeof unrelated.join, 'function');
      const cached = await observeWorkSdkImport(source, load);
      assert.equal(cached.module.route, 'esm');
      assert.equal(cached.verified, false);
    }
    main().catch((error) => { console.error(error); process.exitCode = 1; });
  `,
  );
});

it('cross-checks stale, tampered and incomplete bundle build evidence before embedding', () => {
  const dir = temporary();
  const emitted = join(dir, 'dist');
  mkdirSync(emitted);
  const content = 'export {};\n';
  const digest = createHash('sha256').update(content).digest('hex');
  const files = { 'dist/index.js': digest, 'dist/chunk-test.js': digest };
  for (const file of Object.keys(files)) writeFileSync(join(dir, file), content);
  const attest = (record: unknown) => writeFileSync(join(dir, 'work-sdk-attestation.json'), JSON.stringify(record));
  attest({ policy, files });
  expect(readBundleAttestation(dir)).toEqual(files);
  attest({ policy: { ...policy, version: 'unsupported' }, files });
  expect(() => readBundleAttestation(dir)).toThrow('Stale');
  attest({ policy, files: { 'dist/index.js': digest } });
  expect(() => readBundleAttestation(dir)).toThrow('Incomplete');
  attest({ policy, files });
  writeFileSync(join(dir, 'dist/chunk-test.js'), '// changed\n');
  expect(() => readBundleAttestation(dir)).toThrow('does not match');
});
