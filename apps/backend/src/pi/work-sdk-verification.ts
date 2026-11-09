import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { findPackageJSON, registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PiResolution } from '@pi-kit/protocol';
// eslint-disable-next-line @nx/enforce-module-boundaries -- The bundler and runtime enforce one pinned source policy.
import policy from '../../../backend-runtime/work-sdk-source-policy.json';
import bundledSdkFiles from './work-sdk-bundle';

const agentCoreName = '@earendil-works/pi-agent-core';

type VerifiedSource = { kind: 'source'; sdk: string; core: string };
type VerifiedSdk = VerifiedSource | { kind: 'bundle' };

function pinnedManifest(directory: string, name: string): boolean {
  const file = join(realpathSync(directory), 'package.json');
  if (realpathSync(file) !== file) return false;
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const entry = manifest.exports?.['.'];
  return (
    manifest.name === name &&
    manifest.version === policy.version &&
    manifest.type === 'module' &&
    entry?.import === './dist/index.js' &&
    Object.keys(entry).every((condition) => condition === 'types' || condition === 'import')
  );
}

function matchesFiles(directory: string, files: Readonly<Record<string, string>>): boolean {
  const root = realpathSync(directory);
  return Object.entries(files).every(([path, digest]) => {
    const file = join(root, path);
    return realpathSync(file) === file && createHash('sha256').update(readFileSync(file)).digest('hex') === digest;
  });
}

/** Attest the exact selected import. Package metadata alone cannot authorize a managed or overridden SDK. */
export function verifyWorkSdk(resolution: PiResolution): boolean {
  return inspectWorkSdk(resolution) !== undefined;
}

export function inspectWorkSdk(resolution: PiResolution): VerifiedSdk | undefined {
  try {
    const { packageDir, source, version } = resolution;
    if (version !== policy.version || !pinnedManifest(packageDir, '@earendil-works/pi-coding-agent')) return undefined;
    if (source === 'bundled' && bundledSdkFiles && matchesFiles(packageDir, bundledSdkFiles)) return { kind: 'bundle' };
    if (typeof registerHooks !== 'function' || !matchesFiles(packageDir, policy.codingAgent)) return undefined;
    const sdk = realpathSync(join(packageDir, 'dist/core/sdk.js'));
    // Resolve the package containing the bare ESM import, without evaluating a metadata export.
    const manifest = findPackageJSON(agentCoreName, sdk);
    if (!manifest) return undefined;
    const core = realpathSync(dirname(manifest));
    if (!pinnedManifest(core, agentCoreName) || !matchesFiles(core, policy.agentCore)) return undefined;
    return { kind: 'source', sdk, core: join(core, 'dist/index.js') };
  } catch {
    return undefined;
  }
}

/** Observe Node's real ESM import edge. Cached or customized resolutions without matching proof stay unverified. */
export async function observeWorkSdkImport<T>(source: VerifiedSdk | undefined, load: () => Promise<T>) {
  if (source?.kind !== 'source') return { module: await load(), verified: source?.kind === 'bundle' };
  const parent = pathToFileURL(source.sdk).href;
  const entry = pathToFileURL(source.core).href;
  let seen = false;
  let matches = true;
  let hook: ReturnType<typeof registerHooks>;
  try {
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        if (specifier === agentCoreName && context.parentURL === parent && context.conditions.includes('import')) {
          seen = true;
          matches &&= result.url === entry;
        }
        return result;
      },
    });
  } catch {
    return { module: await load(), verified: false };
  }
  try {
    return { module: await load(), verified: seen && matches };
  } finally {
    hook.deregister();
  }
}
