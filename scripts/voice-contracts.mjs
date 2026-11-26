// Export the owned Zod boundaries and conformance vectors. Build shared-protocol before running this command.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import prettier from 'prettier';
import prettierConfig from '../prettier.config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { z } = require('zod');
const compiled = join(root, 'dist/libs/shared/protocol/src');
const destination = join(root, 'doc/voice/contracts/v1');
const hash = (text) => createHash('sha256').update(text).digest('hex');

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, sorted(item)]),
    );
  return value;
}

function json(value) {
  return prettier.format(JSON.stringify(sorted(value)), { ...prettierConfig, parser: 'json' });
}

function checkedSemanticFixtures(fixtures) {
  assert.ok(Array.isArray(fixtures) && fixtures.length > 0, 'Expected an array of semantic fixtures');
  const serialized = JSON.stringify(fixtures);
  assert.ok(Buffer.byteLength(serialized) <= 128 * 1024, 'Semantic fixture metadata exceeds its publication budget');
  const parsed = JSON.parse(serialized);
  assert.deepEqual(parsed, fixtures, 'Semantic fixtures must contain only lossless JSON data');
  const names = new Set();
  const label = /^[a-z][A-Za-z0-9-]{0,95}(?![\s\S])/;
  for (const fixture of parsed) {
    assert.ok(fixture && typeof fixture === 'object' && !Array.isArray(fixture), 'Expected a semantic fixture object');
    const { kind, name } = fixture;
    assert.ok(typeof kind === 'string' && label.test(kind), 'Invalid semantic fixture kind');
    assert.ok(
      typeof name === 'string' && label.test(name) && !names.has(name),
      'Invalid or duplicate semantic fixture name',
    );
    names.add(name);
  }
  return parsed;
}

// Installed profile packages contribute their owned schemas and vectors to the C-P catalog.
export async function createVoiceContractArtifacts(profileRegistrations = undefined) {
  profileRegistrations ??= await installedProfileRegistrations();
  const entry = join(compiled, 'voice-contracts.js');
  if (!existsSync(entry)) throw new Error('Build shared-protocol first (pnpm exec nx run shared-protocol:build).');
  const { VOICE_CONTRACTS: contracts } = require(entry);
  const { VOICE_CONTRACT_FIXTURES: sourceFixtures } = require(join(compiled, 'voice-contract-fixtures.js'));
  const { VoicePluginManifestSchema } = require(join(compiled, 'voice-plugin.js'));
  const schemas = new Map();
  const pluginManifests = new Map();
  for (const contract of contracts) {
    const entries = Object.entries(contract.schemas);
    if (contract.name === 'C-P') {
      for (const { manifest, schemas: profileSchemas, fixtures } of profileRegistrations) {
        const plugin = VoicePluginManifestSchema.parse(manifest);
        assert.ok(!pluginManifests.has(plugin.pluginId), `Duplicate plugin manifest: ${plugin.pluginId}`);
        for (const profile of plugin.profiles) {
          for (const id of [profile.candidateSchemaId, profile.canonicalSchemaId]) {
            assert.ok(
              Object.hasOwn(profileSchemas, id),
              `${plugin.pluginId} profile ${profile.profileId} v${profile.configSchemaVersion} references unpublished schema ${id}`,
            );
          }
        }
        pluginManifests.set(plugin.pluginId, plugin);
        for (const { schema } of fixtures)
          assert.ok(Object.hasOwn(profileSchemas, schema), `Unregistered profile fixture schema: ${schema}`);
        entries.push(...Object.entries(profileSchemas));
      }
    }
    for (const [name, schema] of entries) {
      assert.equal(schema.meta()?.id, name, `Schema ID mismatch: ${name}`);
      assert.ok(!schemas.has(name), `Duplicate schema: ${name}`);
      schemas.set(name, { contract: contract.name, schema });
    }
  }
  const names = new Set();
  const vectors = [...sourceFixtures, ...profileRegistrations.flatMap(({ fixtures }) => fixtures)];
  const fixtures = vectors.map((source) => {
    const fixture = JSON.parse(JSON.stringify(source));
    assert.ok(!names.has(fixture.name), `Duplicate fixture: ${fixture.name}`);
    names.add(fixture.name);
    const registered = schemas.get(fixture.schema);
    assert.ok(registered, `Unregistered fixture schema: ${fixture.schema}`);
    const result = registered.schema.safeParse(fixture.input);
    assert.equal(result.success, fixture.valid, `Fixture outcome changed: ${fixture.name}`);
    if (fixture.valid)
      assert.deepEqual(result.data, fixture.expected, `Fixture normalization changed: ${fixture.name}`);
    return { contract: registered.contract, ...fixture };
  });
  const artifacts = {};
  const published = [];
  artifacts['fixtures.json'] = await json(fixtures);
  const normalizedFixtures = JSON.parse(artifacts['fixtures.json']);
  for (const contract of contracts) {
    const file = `${contract.name.toLowerCase()}.schemas.json`;
    const schemaPairs = Object.fromEntries(
      [...schemas]
        .filter(([, registered]) => registered.contract === contract.name)
        .map(([name, { schema }]) => [
          name,
          {
            input: z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12', unrepresentable: 'throw' }),
            output: z.toJSONSchema(schema, { io: 'output', target: 'draft-2020-12', unrepresentable: 'throw' }),
          },
        ]),
    );
    artifacts[file] = await json({
      contract: contract.name,
      version: contract.version,
      limits: contract.limits,
      semanticRules: contract.semanticRules,
      ...(contract.semanticFixtures === undefined
        ? {}
        : { semanticFixtures: checkedSemanticFixtures(contract.semanticFixtures) }),
      ...(contract.name === 'C-P' ? { pluginManifests: [...pluginManifests.values()] } : {}),
      schemas: schemaPairs,
    });
    const vectors = normalizedFixtures.filter((fixture) => fixture.contract === contract.name);
    published.push({
      name: contract.name,
      version: contract.version,
      file,
      sha256: hash(artifacts[file] + '\n' + JSON.stringify(vectors)),
    });
  }
  artifacts['manifest.json'] = await json({
    formatVersion: 1,
    schemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    contracts: published,
    files: Object.fromEntries(Object.entries(artifacts).map(([name, content]) => [name, hash(content)])),
  });
  return artifacts;
}

export function verifyOrWriteVoiceContracts(directory, artifacts, check) {
  const actual = existsSync(directory) ? readdirSync(directory) : [];
  const unexpected = actual.filter((name) => !Object.hasOwn(artifacts, name));
  if (unexpected.length)
    throw new Error(`Unexpected generated artifacts: ${unexpected.join(', ')}. No files were deleted.`);
  if (!check) mkdirSync(directory, { recursive: true });
  for (const [name, content] of Object.entries(artifacts)) {
    const file = join(directory, name);
    if (!check) writeFileSync(file, content);
    else if (!existsSync(file)) throw new Error(`${name} is missing. Run node scripts/voice-contracts.mjs.`);
    else if (readFileSync(file, 'utf8') !== content)
      throw new Error(`${name} is out of date. Run node scripts/voice-contracts.mjs and review the changes.`);
  }
}

/** Runtime negotiation uses the very same schema-and-vector digests as the published manifest. */
export async function verifyOrWriteVoiceContractHashes(file, artifacts, check) {
  const contracts = JSON.parse(artifacts['manifest.json']).contracts.map(({ name, version, sha256 }) => ({
    name,
    version,
    sha256,
  }));
  const content = await prettier.format(
    '// Generated by scripts/voice-contracts.mjs. Do not edit.\n' +
      `export const VOICE_CONTRACT_HASHES = ${JSON.stringify(contracts)} as const;\n`,
    { ...prettierConfig, parser: 'typescript' },
  );
  if (!check) writeFileSync(file, content);
  else if (!existsSync(file) || readFileSync(file, 'utf8') !== content)
    throw new Error('Runtime voice contract hashes are out of date. Run node scripts/voice-contracts.mjs.');
}

let installedProfiles;
function installedProfileRegistrations() {
  installedProfiles ??= build({
    entryPoints: [join(root, 'plugins/pipecat/registration.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
  })
    .then(
      ({ outputFiles }) =>
        import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`),
    )
    .then(({ pipecatRegistration }) => [pipecatRegistration]);
  return installedProfiles;
}

/** Publish an owned boundary without rewriting unrelated contracts during integration. */
export async function selectVoiceContractArtifacts(artifacts, directory, names) {
  if (!names.length) return artifacts;
  const original = Object.fromEntries(
    readdirSync(directory).map((name) => [name, readFileSync(join(directory, name), 'utf8')]),
  );
  const manifest = JSON.parse(original['manifest.json']);
  const generated = JSON.parse(artifacts['manifest.json']);
  for (const name of names) {
    const entry = generated.contracts.find((item) => item.name === name);
    if (!entry) throw new Error(`Unknown voice contract: ${name}`);
    original[entry.file] = artifacts[entry.file];
    manifest.contracts = manifest.contracts.map((item) => (item.name === name ? entry : item));
    manifest.files[entry.file] = generated.files[entry.file];
  }
  const generatedFixtures = JSON.parse(artifacts['fixtures.json']);
  const replaced = new Set();
  const fixtures = JSON.parse(original['fixtures.json']).flatMap((item) => {
    if (!names.includes(item.contract)) return [item];
    if (replaced.has(item.contract)) return [];
    replaced.add(item.contract);
    return generatedFixtures.filter((entry) => entry.contract === item.contract);
  });
  for (const name of names)
    if (!replaced.has(name)) fixtures.push(...generatedFixtures.filter((item) => item.contract === name));
  original['fixtures.json'] = await json(fixtures);
  manifest.files['fixtures.json'] = hash(original['fixtures.json']);
  original['manifest.json'] = await json(manifest);
  return original;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const selected = args.filter((arg) => arg.startsWith('--contract=')).map((arg) => arg.slice('--contract='.length));
  if (args.some((arg) => arg !== '--check' && !arg.startsWith('--contract=')))
    throw new Error('Usage: node scripts/voice-contracts.mjs [--check] [--contract=C-D]');
  const artifacts = await selectVoiceContractArtifacts(await createVoiceContractArtifacts(), destination, selected);
  verifyOrWriteVoiceContracts(destination, artifacts, args.includes('--check'));
  await verifyOrWriteVoiceContractHashes(
    join(root, 'libs/shared/protocol/src/voice-contract-hashes.generated.ts'),
    artifacts,
    args.includes('--check'),
  );
  console.log(
    args.includes('--check')
      ? 'Voice contracts and conformance fixtures are up to date.'
      : 'Voice contracts and conformance fixtures generated.',
  );
}
