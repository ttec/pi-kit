import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { selectVoiceContractArtifacts } from './voice-contracts.mjs';

test('publishes only selected contract bytes and keeps unrelated vectors and negotiation entries', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'voice-contract-selection-'));
  const entry = (name, version) => ({ name, version, file: `${name}.json`, sha256: `digest-${name}-${version}` });
  const manifest = (version) =>
    JSON.stringify({
      contracts: [entry('C-H', version), entry('C-D', version)],
      files: { 'C-H.json': 'old-history', 'C-D.json': 'old-delivery', 'fixtures.json': 'old-vectors' },
    });
  const fixture = (contract, value) => ({ contract, value });
  const old = {
    'manifest.json': manifest(1),
    'C-H.json': 'history-v1',
    'C-D.json': 'delivery-v1',
    'fixtures.json': JSON.stringify([fixture('C-H', 'old'), fixture('C-D', 'old')]),
  };
  const generated = {
    'manifest.json': manifest(2),
    'C-H.json': 'history-v2',
    'C-D.json': 'delivery-v2',
    'fixtures.json': JSON.stringify([fixture('C-H', 'new'), fixture('C-D', 'new')]),
  };
  try {
    for (const [name, content] of Object.entries(old)) writeFileSync(join(directory, name), content);
    const selected = await selectVoiceContractArtifacts(generated, directory, ['C-D']);
    assert.equal(selected['C-H.json'], old['C-H.json']);
    assert.equal(selected['C-D.json'], generated['C-D.json']);
    assert.deepEqual(JSON.parse(selected['manifest.json']).contracts, [entry('C-H', 1), entry('C-D', 2)]);
    assert.deepEqual(JSON.parse(selected['fixtures.json']), [fixture('C-H', 'old'), fixture('C-D', 'new')]);
    assert.equal(readFileSync(join(directory, 'C-D.json'), 'utf8'), 'delivery-v1');
    for (const [name, content] of Object.entries(selected)) writeFileSync(join(directory, name), content);
    assert.deepEqual(await selectVoiceContractArtifacts(generated, directory, ['C-D']), selected);
    const both = await selectVoiceContractArtifacts(generated, directory, ['C-D', 'C-H']);
    assert.deepEqual(JSON.parse(both['fixtures.json']), [fixture('C-H', 'new'), fixture('C-D', 'new')]);
    await assert.rejects(selectVoiceContractArtifacts(generated, directory, ['unknown']), /Unknown voice contract/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
