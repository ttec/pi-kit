const { build } = require('esbuild');
const { resolve } = require('node:path');

/** Bundle the same C-P parsers into the isolated document, without a browser network import. */
async function bundleVoiceSettingsRuntime() {
  const result = await build({
    entryPoints: [resolve(__dirname, 'src/voice-settings/voice-settings-runtime.ts')],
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

module.exports = {
  bundleVoiceSettingsRuntime,
  voiceSettingsRuntimePlugin: {
    name: 'voice-settings-runtime',
    setup(backend) {
      backend.onLoad({ filter: /voice-settings-runtime\.bundle\.ts$/ }, async () => ({
        contents: `export default ${JSON.stringify(await bundleVoiceSettingsRuntime())};`,
        loader: 'js',
      }));
    },
  },
};
