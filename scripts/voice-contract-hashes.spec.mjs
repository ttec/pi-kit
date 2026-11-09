import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { createVoiceContractArtifacts, verifyOrWriteVoiceContractHashes } from './voice-contracts.mjs';

test('runtime negotiation hashes come from the actual deterministic published manifest and drift is refused', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-kit-runtime-contracts-'));
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  try {
    const artifacts = await createVoiceContractArtifacts();
    const file = join(directory, 'hashes.ts');
    await assert.rejects(verifyOrWriteVoiceContractHashes(file, artifacts, true), /out of date/);
    await verifyOrWriteVoiceContractHashes(file, artifacts, false);
    await verifyOrWriteVoiceContractHashes(file, await createVoiceContractArtifacts(), true);
    const output = readFileSync(file, 'utf8');
    for (const contract of JSON.parse(artifacts['manifest.json']).contracts)
      assert.ok(output.includes(contract.sha256));
    writeFileSync(file, 'edited');
    await assert.rejects(verifyOrWriteVoiceContractHashes(file, artifacts, true), /out of date/);
    assert.equal(readFileSync(file, 'utf8'), 'edited');
  } finally {
    rmSync(directory, { recursive: true });
  }
});
