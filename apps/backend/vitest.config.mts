import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const historyProcessingBuild = createRequire(import.meta.url)('./history-processing-build.cjs') as {
  historyProcessingWorkerName: string;
  bundleHistoryProcessing(outfile: string): Promise<void>;
};

const lib = (name: string) => fileURLToPath(new URL(`../../libs/shared/${name}/src/index.ts`, import.meta.url));

export default defineConfig(async () => {
  // Vitest can retain the transformed module across invocations. Keep the rebuilt asset at a stable cache path.
  const assets = join(dirname(fileURLToPath(import.meta.url)), 'node_modules', '.vite', 'history-processing');
  const worker = join(assets, historyProcessingBuild.historyProcessingWorkerName);
  await historyProcessingBuild.bundleHistoryProcessing(worker);
  return {
    plugins: [
      {
        name: 'history-processing-test-asset',
        transform(_code, id) {
          if (id.endsWith('/history-processing-location.ts')) {
            return `export const historyProcessingWorkerPath = ${JSON.stringify(worker)};`;
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@pi-kit/sandbox/durable': fileURLToPath(new URL('../../packages/pi-sandbox/dist/durable.js', import.meta.url)),
        '@pi-kit/protocol': lib('protocol'),
        '@pi-kit/pi-adapter': lib('pi-adapter'),
        '@pi-kit/secret-store': lib('secret-store'),
        '@pi-kit/service-host': lib('service-host'),
        '@pi-kit/api/generated': fileURLToPath(
          new URL('../../libs/shared/api/src/generated/index.ts', import.meta.url),
        ),
      },
    },
    test: { include: ['src/**/*.spec.ts'], environment: 'node' },
  };
});
