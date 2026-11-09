import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { createVoiceContractArtifacts, verifyOrWriteVoiceContracts } from './voice-contracts.mjs';

function withDirectory(run) {
  const parent = resolve(tmpdir());
  const directory = mkdtempSync(join(parent, 'pi-kit-voice-contract-test-'));
  assert.ok(resolve(directory).startsWith(parent + sep));
  try {
    return run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('exports deterministic schemas, normalized conformance vectors and content-addressed contract hashes', async () => {
  const first = await createVoiceContractArtifacts();
  assert.deepEqual(first, await createVoiceContractArtifacts());
  const manifest = JSON.parse(first['manifest.json']);
  assert.deepEqual(
    manifest.contracts.map((contract) => contract.name),
    ['C-0', 'C-H'],
  );
  for (const [file, hash] of Object.entries(manifest.files))
    assert.equal(createHash('sha256').update(first[file]).digest('hex'), hash);
  for (const contract of manifest.contracts) {
    const schemas = JSON.parse(first[contract.file]);
    const fixtures = JSON.parse(first['fixtures.json']).filter((fixture) => fixture.contract === contract.name);
    const hash = createHash('sha256')
      .update(first[contract.file] + '\n' + JSON.stringify(fixtures))
      .digest('hex');
    assert.equal(contract.sha256, hash);
    assert.ok(Object.keys(schemas.schemas).length > 0);
    assert.ok(schemas.semanticRules.length > 0);
    for (const pair of Object.values(schemas.schemas)) {
      assert.equal(pair.input.$schema, 'https://json-schema.org/draft/2020-12/schema');
      assert.equal(pair.output.$schema, 'https://json-schema.org/draft/2020-12/schema');
    }
  }
});

test('check detects content drift without overwriting the changed artifact', async () => {
  const artifacts = await createVoiceContractArtifacts();
  withDirectory((directory) => {
    verifyOrWriteVoiceContracts(directory, artifacts, false);
    verifyOrWriteVoiceContracts(directory, artifacts, true);
    const file = join(directory, 'fixtures.json');
    writeFileSync(file, 'user change\n');
    assert.throws(() => verifyOrWriteVoiceContracts(directory, artifacts, true), /out of date/);
    assert.equal(readFileSync(file, 'utf8'), 'user change\n');
  });
});

test('check detects missing and extra files without creating or deleting them', async () => {
  const artifacts = await createVoiceContractArtifacts();
  withDirectory((directory) => {
    assert.throws(() => verifyOrWriteVoiceContracts(directory, artifacts, true), /missing/);
    assert.deepEqual(readdirSync(directory), []);
    verifyOrWriteVoiceContracts(directory, artifacts, false);
    writeFileSync(join(directory, 'unexpected.json'), '{}\n');
    assert.throws(() => verifyOrWriteVoiceContracts(directory, artifacts, true), /Unexpected/);
    assert.equal(readFileSync(join(directory, 'unexpected.json'), 'utf8'), '{}\n');
  });
});
