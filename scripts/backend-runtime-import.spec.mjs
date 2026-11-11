import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';

test('the staged Pi runtime imports its complete ESM dependency graph', () => {
  const assets = resolve('dist/apps/backend-runtime/assets');
  const natives = resolve('dist/apps/backend-runtime-natives/node_modules');
  assert.ok(existsSync(join(assets, 'pi/dist/index.js')), 'Build backend-runtime:bundle-pi first.');
  assert.ok(existsSync(natives), 'Build backend-runtime:bundle-natives first.');
  const directory = mkdtempSync(join(tmpdir(), 'pi-kit-runtime-import-'));
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  try {
    const backend = join(directory, 'backend');
    cpSync(assets, join(backend, 'assets'), { recursive: true });
    cpSync(natives, join(backend, 'node_modules'), { recursive: true });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => /^(SystemRoot|WINDIR|TEMP|TMP|PATH|PATHEXT|COMSPEC)$/i.test(key)),
    );
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
         import { pathToFileURL } from 'node:url';
         import { resolve } from 'node:path';
         const pi = await import(pathToFileURL(resolve('backend/assets/pi/dist/index.js')));
         assert.equal(typeof pi.createAgentSession, 'function');
         assert.equal(typeof pi.ModelRuntime.create, 'function');
         await import(pathToFileURL(resolve('backend/assets/pi/dist/mcp.js')));
         await import(pathToFileURL(resolve('backend/assets/pi/dist/codemode.js')));`,
      ],
      {
        cwd: directory,
        env: { ...env, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: join(directory, 'agent') },
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
