const { createHash } = require('node:crypto');
const { readFileSync, readdirSync, realpathSync, writeFileSync } = require('node:fs');
const { findPackageJSON } = require('node:module');
const { dirname, isAbsolute, join, relative, resolve } = require('node:path');
const policy = require('./work-sdk-source-policy.json');

const outputDir = resolve(__dirname, '../../dist/apps/backend-runtime/assets/pi');
const attestationFile = join(outputDir, 'work-sdk-attestation.json');
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const manifest = (path) => JSON.parse(readFileSync(path, 'utf8'));
const packageName = '@earendil-works/pi-agent-core';
const codingName = '@earendil-works/pi-coding-agent';

function pinnedInputs() {
  const coding = realpathSync(resolve(__dirname, '../../node_modules', codingName));
  const sdk = realpathSync(join(coding, 'dist/core/sdk.js'));
  const corePackage = findPackageJSON(packageName, sdk);
  if (!corePackage) throw new Error('The pi SDK core package could not be resolved.');
  const core = realpathSync(dirname(corePackage));
  const inputs = new Map();
  for (const [directory, name, files] of [
    [coding, codingName, policy.codingAgent],
    [core, packageName, policy.agentCore],
  ]) {
    const manifestPath = join(directory, 'package.json');
    const pkg = manifest(manifestPath);
    const entry = pkg.exports?.['.'];
    if (
      realpathSync(manifestPath) !== manifestPath ||
      pkg.name !== name ||
      pkg.version !== policy.version ||
      pkg.type !== 'module' ||
      entry?.import !== './dist/index.js' ||
      Object.keys(entry).some((condition) => condition !== 'types' && condition !== 'import')
    )
      throw new Error('Unexpected installed pi work-delivery SDK revision.');
    for (const [file, expected] of Object.entries(files)) {
      const path = realpathSync(join(directory, file));
      if (path !== join(directory, file) || sha256(path) !== expected)
        throw new Error('Unexpected installed pi work-delivery SDK input: ' + file);
      inputs.set(path, expected);
    }
  }
  return { inputs, sdk, core: join(core, 'dist/index.js'), coding: join(coding, 'dist/index.js') };
}

function bundlePaths(files) {
  const paths = Object.keys(files).sort();
  if (
    !paths.includes('dist/index.js') ||
    paths.some(
      (path) =>
        !/^dist\/(?:[\w.-]+\/)*[\w.-]+\.js$/.test(path) ||
        path.split('/').some((segment) => segment === '.' || segment === '..') ||
        !/^[\da-f]{64}$/.test(files[path]),
    )
  )
    throw new Error('Incomplete pi work-delivery bundle attestation.');
  return paths;
}

function readBundleAttestation(directory = outputDir) {
  const attestation = manifest(join(directory, 'work-sdk-attestation.json'));
  if (JSON.stringify(attestation.policy) !== JSON.stringify(policy))
    throw new Error('Stale pi work-delivery bundle source attestation.');
  const paths = bundlePaths(attestation.files);
  const emitted = readdirSync(join(directory, 'dist'), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    // Static export assets and the separately built worker are copied by Nx, not emitted by this bundle.
    .filter((path) => !path.startsWith('dist/core/export-html/') && path !== 'dist/codemode-worker.js')
    .sort();
  if (JSON.stringify(emitted) !== JSON.stringify(paths))
    throw new Error('Incomplete pi work-delivery bundle attestation.');
  for (const path of paths) {
    if (sha256(join(directory, path)) !== attestation.files[path])
      throw new Error('The emitted pi work-delivery bundle does not match its build attestation.');
  }
  return attestation.files;
}

exports.readBundleAttestation = readBundleAttestation;

exports.workSdkProvenancePlugin = {
  name: 'work-sdk-provenance',
  setup(build) {
    build.initialOptions.metafile = true;
    let before;
    build.onStart(() => {
      before = pinnedInputs();
    });
    build.onEnd((result) => {
      if (result.errors.length) return;
      const cwd = build.initialOptions.absWorkingDir ?? process.cwd();
      const actualInputs = new Map(
        Object.entries(result.metafile.inputs)
          .filter(
            ([path]) =>
              /(?:pi-coding-agent|pi-agent-core)[\\/]dist[\\/]/.test(path) || /src[\\/]pi[\\/]index\.mjs$/.test(path),
          )
          .map(([path, input]) => [realpathSync(resolve(cwd, path)), input]),
      );
      const after = pinnedInputs();
      const imports = (from, specifier, expected) =>
        actualInputs
          .get(from)
          ?.imports.some(
            (edge) =>
              edge.kind === 'import-statement' &&
              edge.original === specifier &&
              !edge.external &&
              realpathSync(resolve(cwd, edge.path)) === expected,
          );
      const bundleEntry = realpathSync(join(__dirname, 'src/pi/index.mjs'));
      if (
        [...before.inputs].some(([path, hash]) => !actualInputs.has(path) || after.inputs.get(path) !== hash) ||
        !imports(bundleEntry, codingName, after.coding) ||
        !imports(after.sdk, packageName, after.core)
      )
        throw new Error('The pi bundle omitted or replaced a pinned work-delivery SDK source input.');
      const files = {};
      for (const path of Object.keys(result.metafile.outputs)) {
        const actual = resolve(cwd, path);
        const name = relative(outputDir, actual).replaceAll('\\', '/');
        if (!name.endsWith('.js') || name.startsWith('../') || isAbsolute(name)) continue;
        files[name] = sha256(actual);
      }
      bundlePaths(files);
      writeFileSync(attestationFile, JSON.stringify({ policy, files }));
    });
  },
};

exports.workSdkBundlePlugin = {
  name: 'work-sdk-bundle',
  setup(build) {
    build.onLoad({ filter: /work-sdk-bundle\.ts$/ }, () => {
      pinnedInputs();
      return { contents: `export default ${JSON.stringify(readBundleAttestation())};`, loader: 'js' };
    });
  },
};
