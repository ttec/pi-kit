/* Run with the workspace Electron executable from the repository root after building renderer. */
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { resolve } = require('node:path');
const { app, BrowserWindow, session } = require('electron');
const { build } = require('esbuild');

const useHardware = process.argv.includes('--device');
const profile = resolve('tmp/t22-electron-smoke');
mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
if (!useHardware) app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('mute-audio');

const fixture = require('../contracts/v1/fixtures.json').find(
  ({ contract, name }) => contract === 'C-A' && name === 'audio-connection-initial-epochs',
);
const { playbackEpoch: _playbackEpoch, ...initial } = fixture.input;
const connection = { ...initial, negotiation: { ...initial.negotiation, directions: 'capture' } };
const worklet = readFileSync('dist/apps/renderer/browser/audio/voice-capture-worklet.js');

const entry = `
  import { BrowserVoiceAudio } from './libs/chat/data/src/lib/voice-chat/audio/voice-audio-adapter';
  import { advanceVoiceAudioCursor, decodeVoiceAudioFrame } from '@pi-kit/protocol';

  window.runAudioSmoke = async () => {
    const connection = ${JSON.stringify(connection)};
    const contexts = [];
    const streams = [];
    const originalContext = window.AudioContext;
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.AudioContext = class extends originalContext {
      constructor() { super(); contexts.push(this); }
    };
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await getUserMedia(constraints);
      streams.push(stream);
      return stream;
    };

    let claimReleases = 0;
    let regular = 0;
    let tailSamples = 0;
    let state;
    let cursor = { direction: 'capture', streamEpoch: 0, sequence: 0, sampleOffset: '0' };
    const adapter = new BrowserVoiceAudio({
      capturePort: { acquire: () => ({ release: () => { claimReleases++; } }) },
      state: (value) => { state = value; },
      connect: async () => ({
        connection,
        listen: () => () => {},
        close: () => {},
        requestInterruption: async () => {},
        write: async (messages) => {
          const { header } = decodeVoiceAudioFrame(messages.at(-1));
          cursor = advanceVoiceAudioCursor(cursor, header, messages.length === 2 ? messages[0] : undefined);
          if (header.sampleCount === connection.negotiation.format.captureBlockSamples) regular++;
          else tailSamples = header.sampleCount;
        },
      }),
    });
    try {
      await adapter.start(connection.session);
      const started = state;
      for (let index = 0; index < 100 && regular < 5 && state.phase === 'active'; index++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const drained = await adapter.flushCapture();
      adapter.close();
      for (let index = 0; index < 100 && contexts.some(({ state }) => state !== 'closed'); index++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return {
        started, drained, regular, tailSamples, claimReleases,
        negotiatedRateHz: connection.negotiation.format.sampleRateHz,
        tracks: streams.flatMap((stream) => stream.getTracks().map(({ readyState }) => readyState)),
        contexts: contexts.map(({ state }) => state),
      };
    } finally {
      adapter.close();
    }
  };
`;

async function smoke() {
  const script = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), sourcefile: 't22-smoke.ts', loader: 'ts' },
    tsconfig: 'tsconfig.base.json',
    bundle: true,
    write: false,
    platform: 'browser',
  });
  const assets = new Map([
    ['/', ['text/html', '<!doctype html><meta charset="utf-8"><script src="/smoke.js"></script>']],
    ['/smoke.js', ['text/javascript', script.outputFiles[0].contents]],
    ['/audio/voice-capture-worklet.js', ['text/javascript', worklet]],
  ]);
  const server = createServer((request, response) => {
    const asset = assets.get(request.url);
    if (!asset) {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, {
        'Content-Type': asset[0],
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; worker-src 'self'",
      })
      .end(asset[1]);
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const isolated = session.fromPartition('t22-audio-smoke');
  isolated.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin, details) =>
      permission === 'media' && requestingOrigin === origin && details.isMainFrame && details.mediaType === 'audio',
  );
  isolated.setPermissionRequestHandler((_contents, permission, approve, details) =>
    approve(
      permission === 'media' &&
        details.isMainFrame &&
        new URL(details.requestingUrl).origin === origin &&
        details.mediaTypes?.length === 1 &&
        details.mediaTypes[0] === 'audio',
    ),
  );
  const window = new BrowserWindow({
    show: false,
    webPreferences: { session: isolated, sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  try {
    await window.loadURL(origin);
    const result = await window.webContents.executeJavaScript('window.runAudioSmoke()', true);
    console.log(
      JSON.stringify({ mode: useHardware ? 'device' : 'synthetic', electron: process.versions.electron, ...result }),
    );
    assert.equal(result.started?.phase, 'active');
    assert.ok(result.started.captureRates.contextHz > 0);
    assert.ok(result.regular >= 5);
    assert.equal(result.drained, true);
    assert.equal(result.claimReleases, 1);
    assert.deepEqual(result.tracks, ['ended']);
    assert.deepEqual(result.contexts, ['closed']);
  } finally {
    window.destroy();
    server.close();
  }
}

const deadline = setTimeout(() => {
  console.error('T22 audio smoke timed out.');
  app.exit(1);
}, 20_000);
app
  .whenReady()
  .then(smoke)
  .then(
    () => {
      clearTimeout(deadline);
      app.exit(0);
    },
    (error) => {
      clearTimeout(deadline);
      console.error(error);
      app.exit(1);
    },
  );
