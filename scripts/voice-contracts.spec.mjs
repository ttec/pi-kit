import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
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
    ['C-0', 'C-H', 'C-P', 'C-L', 'C-D'],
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

test('publishes plugin-owned candidate and strict canonical schemas with their conformance vectors', async () => {
  const ExampleProfileCanonical = z
    .strictObject({
      fixedConfig: z.strictObject({ model: z.string() }),
      mutableConfig: z.strictObject({ voice: z.string() }),
    })
    .meta({ id: 'ExampleProfileCanonical' });
  const ExampleProfileCandidate = z
    .strictObject({
      fixedConfig: ExampleProfileCanonical.shape.fixedConfig,
      mutableConfig: z.strictObject({ voice: z.string().default('example-voice') }).prefault({}),
    })
    .pipe(ExampleProfileCanonical)
    .meta({ id: 'ExampleProfileCandidate' });
  const input = { fixedConfig: { model: 'example-model' } };
  const canonical = { ...input, mutableConfig: { voice: 'example-voice' } };
  const profile = {
    profileId: 'example-profile',
    configSchemaVersion: 1,
    candidateSchemaId: 'ExampleProfileCandidate',
    canonicalSchemaId: 'ExampleProfileCanonical',
  };
  const pluginManifest = {
    pluginId: 'example-plugin',
    pluginVersion: '1.0.0',
    settingsResourceId: 'example-settings',
    profiles: [profile],
  };
  const registration = {
    manifest: pluginManifest,
    schemas: { ExampleProfileCandidate, ExampleProfileCanonical },
    fixtures: [
      {
        name: 'example-profile-default',
        schema: 'ExampleProfileCandidate',
        valid: true,
        input,
        expected: canonical,
      },
      { name: 'example-profile-canonical-omission', schema: 'ExampleProfileCanonical', valid: false, input },
    ],
  };

  const artifacts = await createVoiceContractArtifacts([registration]);
  const catalog = JSON.parse(artifacts['c-p.schemas.json']);
  assert.deepEqual(catalog.pluginManifests, [pluginManifest]);
  const manifest = JSON.parse(artifacts['manifest.json']);
  const published = manifest.contracts.find(({ name }) => name === 'C-P');
  const original = JSON.parse((await createVoiceContractArtifacts())['manifest.json']).contracts;
  assert.notEqual(published.sha256, original.find(({ name }) => name === 'C-P').sha256);
  const candidateInput = catalog.schemas.ExampleProfileCandidate.input;
  const canonicalOutput = catalog.schemas.ExampleProfileCanonical.output;
  assert.equal(candidateInput.$ref, '#/$defs/ExampleProfileCandidate');
  assert.equal(canonicalOutput.$ref, '#/$defs/ExampleProfileCanonical');
  assert.deepEqual(candidateInput.$defs.ExampleProfileCandidate.required, ['fixedConfig']);
  assert.deepEqual(canonicalOutput.$defs.ExampleProfileCanonical.required, ['fixedConfig', 'mutableConfig']);
  withDirectory((directory) => {
    verifyOrWriteVoiceContracts(directory, artifacts, false);
    verifyOrWriteVoiceContracts(directory, artifacts, true);
  });
  const fixtures = JSON.parse(artifacts['fixtures.json']);
  assert.deepEqual(
    fixtures.find(({ name }) => name === 'example-profile-default'),
    {
      contract: 'C-P',
      ...registration.fixtures[0],
    },
  );
  const { schemas } = registration;
  await assert.rejects(
    createVoiceContractArtifacts([
      {
        ...registration,
        manifest: { ...pluginManifest, profiles: [{ ...profile, candidateSchemaId: 'VoicePluginConfigCandidate' }] },
      },
    ]),
    /unpublished schema VoicePluginConfigCandidate/i,
  );
  await assert.rejects(
    createVoiceContractArtifacts([
      {
        ...registration,
        schemas: { ExampleProfileCandidate: schemas.ExampleProfileCandidate },
        fixtures: registration.fixtures.slice(0, 1),
      },
    ]),
    /unpublished schema ExampleProfileCanonical/i,
  );
  await assert.rejects(createVoiceContractArtifacts([registration, registration]), /Duplicate plugin manifest/);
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
