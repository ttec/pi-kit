import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stageBackendEntrypoints } from './backend-entrypoints.mjs';

for (const scenario of ['existing closure', 'missing main', 'unshipped main dependency']) {
  test(`backend entry staging: ${scenario}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'pk-backend-entries-'));
    const source = join(root, 'source');
    const destination = join(root, 'staged');
    mkdirSync(source);
    mkdirSync(destination);
    const main = {
      entryPoint: 'apps/backend/src/main.ts',
      imports: [{ path: scenario === 'unshipped main dependency' ? 'unexpected-native' : 'node:fs', external: true }],
    };
    writeFileSync(join(source, 'meta.json'), JSON.stringify({ outputs: scenario === 'missing main' ? {} : { main } }));
    writeFileSync(join(source, 'main.js'), 'main artifact');
    // An old build output must not be required or included in a newly staged runtime.
    writeFileSync(join(source, 'work-delivery-setup.js'), 'retired setup artifact');
    try {
      if (scenario === 'existing closure') {
        stageBackendEntrypoints(source, destination);
        assert.equal(readFileSync(join(destination, 'main.js'), 'utf8'), 'main artifact');
        assert.equal(existsSync(join(destination, 'work-delivery-setup.js')), false);
      } else {
        assert.throws(
          () => stageBackendEntrypoints(source, destination),
          scenario === 'missing main' ? /Missing backend entry/ : /Unexpected runtime import/,
        );
        assert.equal(existsSync(join(destination, 'main.js')), false);
        assert.equal(existsSync(join(destination, 'work-delivery-setup.js')), false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
