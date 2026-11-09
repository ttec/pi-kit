const { build } = require('esbuild');
const { resolve } = require('node:path');

const historyProcessingWorkerName = 'pi-history-processing.worker.cjs';

async function bundleHistoryProcessing(outfile) {
  await build({
    entryPoints: [resolve(__dirname, 'src/threads/history-processing.worker.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    minify: true,
    tsconfig: resolve(__dirname, '../../tsconfig.base.json'),
    outfile,
  });
}

module.exports = {
  bundleHistoryProcessing,
  historyProcessingWorkerName,
  historyProcessingPlugin: {
    name: 'history-processing-asset',
    setup(backend) {
      backend.onEnd(async ({ errors }) => {
        if (errors.length) return;
        await bundleHistoryProcessing(resolve(backend.initialOptions.outdir, 'assets', historyProcessingWorkerName));
      });
    },
  },
};
