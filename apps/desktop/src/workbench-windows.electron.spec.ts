import { afterAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const require = createRequire(resolve('vitest.config.mts'));
let scratch: string | undefined;
afterAll(async () => {
  if (!scratch) return;
  const directory = resolve(scratch);
  if (dirname(directory) !== resolve(tmpdir()) || !basename(directory).startsWith('pi-kit-workbench-probe-'))
    throw new Error('Unexpected workbench fixture cleanup path.');
  await rm(directory, { recursive: true, force: true });
});

describe.skipIf(process.env['PI_KIT_WORKBENCH_ELECTRON_PROBE'] !== '1')('actual desktop workbench navigation', () => {
  it('isolates, authenticates and verifies the fixed-owner renderer before exposing it', async () => {
    const root = resolve('../..');
    scratch = await mkdtemp(join(tmpdir(), 'pi-kit-workbench-probe-'));
    const artifacts = scratch;
    await mkdir(join(artifacts, 'profile'));
    await build({
      absWorkingDir: root,
      entryPoints: {
        probe: 'apps/desktop/test/workbench-electron-probe.ts',
        preload: 'apps/desktop/src/preload.ts',
      },
      outdir: artifacts,
      outExtension: { '.js': '.cjs' },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      tsconfig: resolve(root, 'tsconfig.base.json'),
      external: ['electron'],
    });
    const executable = process.env['PI_KIT_ELECTRON_BINARY'] || (require('electron') as string);
    const renderer = resolve(root, 'dist/apps/renderer/browser');
    const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const env = { ...process.env };
      delete env['ELECTRON_RUN_AS_NODE'];
      const child = spawn(executable, [join(artifacts, 'probe.cjs'), renderer], {
        cwd: artifacts,
        env,
      });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error(`Workbench Electron probe timed out.\n${output}`));
      }, 45_000);
      child.on('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.on('exit', (code) => {
        clearTimeout(timeout);
        resolve({ code, output });
      });
    });
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('WORKBENCH_PROBE_OK');
    expect(result.output).toContain('WORKBENCH_ARTIFACT_AUTHORITY_OK');
    console.log(
      result.output
        .split('\n')
        .filter((line) => line.startsWith('WORKBENCH_'))
        .join('\n'),
    );
  }, 55_000);
});
