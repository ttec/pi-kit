const { build } = require('esbuild');
const { readFile } = require('node:fs/promises');
const { dirname, resolve } = require('node:path');

async function bundleSettingsScript(entryPoint) {
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'chrome140',
    minify: true,
    legalComments: 'none',
    tsconfig: resolve(__dirname, '../../tsconfig.base.json'),
  });
  return result.outputFiles[0].text;
}

/** Bundle the same C-P parsers into the isolated document, without a browser network import. */
function bundleVoiceSettingsRuntime() {
  return bundleSettingsScript(resolve(__dirname, 'src/voice-settings/voice-settings-runtime.ts'));
}

module.exports = {
  bundleVoiceSettingsRuntime,
  voiceSettingsRuntimePlugin: {
    name: 'voice-settings-runtime',
    setup(backend) {
      backend.onLoad({ filter: /voice-settings-runtime\.bundle\.ts$/ }, async () => ({
        contents: `export default ${JSON.stringify(await bundleVoiceSettingsRuntime())};`,
        loader: 'js',
      }));
      backend.onLoad({ filter: /pipecat[\\/]modular[\\/]editor\.bundle\.ts$/ }, async ({ path }) => {
        const directory = dirname(path);
        const [script, style] = await Promise.all([
          bundleSettingsScript(resolve(directory, 'editor.ts')),
          readFile(resolve(directory, 'editor.css'), 'utf8'),
        ]);
        return { contents: `export default ${JSON.stringify({ script, style })};`, loader: 'js' };
      });
    },
  },
};
