import { cpSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join } from 'node:path';
import runtime from './backend-runtime.cjs';

/** Stage only reviewed backend entries; every entry must use the existing shipped runtime closure. */
export function stageBackendEntrypoints(source, destination) {
  const meta = JSON.parse(readFileSync(join(source, 'meta.json'), 'utf8'));
  const entries = [
    ['apps/backend/src/main.ts', 'main.js'],
    ['apps/backend/src/work-delivery-setup.ts', 'work-delivery-setup.js'],
  ];
  const isPackage = (specifier, name) => specifier === name || specifier.startsWith(`${name}/`);
  for (const [entry] of entries) {
    const output = Object.values(meta.outputs).find((candidate) => candidate.entryPoint === entry);
    if (!output) throw new Error(`Missing backend entry ${entry}; build the backend before staging.`);
    for (const dependency of output.imports) {
      if (!dependency.external || isBuiltin(dependency.path)) continue;
      if (runtime.optionalImports.some((name) => isPackage(dependency.path, name))) continue;
      if (
        ![...runtime.nativePackages, ...runtime.optionalNativePackages].some((name) => isPackage(dependency.path, name))
      )
        throw new Error(
          `Unexpected runtime import ${dependency.path} in ${entry}: bundle its JavaScript or explicitly document why it must stay external.`,
        );
    }
  }
  for (const [, file] of entries) cpSync(join(source, file), join(destination, file));
}
