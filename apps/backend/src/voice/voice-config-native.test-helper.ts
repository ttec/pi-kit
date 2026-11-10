import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import type { INestApplication } from '@nestjs/common';
import type { VoiceConfigOpened } from '@pi-kit/protocol';
import type { Response } from 'express';
import { build } from 'esbuild';
import { voiceSettingsDocument, type VoiceSettingsAsset } from '../voice-settings/voice-settings-assets';

/** Real hidden Electron UI -> bound source -> generated SDK -> authenticated Nest/SQLite fixture. */
export async function probeVoiceConfig(input: {
  app: INestApplication;
  url: string;
  directory: string;
  opened: VoiceConfigOpened;
  asset: VoiceSettingsAsset;
  serveFrame(document: { html: string; csp: string }): void;
}): Promise<unknown> {
  const require = createRequire(import.meta.url);
  const { bundleVoiceSettingsRuntime } = require('../../voice-settings-build.cjs') as {
    bundleVoiceSettingsRuntime(): Promise<string>;
  };
  const document = voiceSettingsDocument(await bundleVoiceSettingsRuntime(), input.asset);
  const source = resolve('../../libs/settings/data/src/lib/voice-settings-source.ts').replaceAll('\\', '/');
  const client = resolve('../../libs/shared/api/src/lib/typed-client.ts').replaceAll('\\', '/');
  const host = await build({
    stdin: {
      contents: `
      import { bindVoiceSettingsSource } from ${JSON.stringify(source)};
      import { createTypedClient } from ${JSON.stringify(client)};
      const client=createTypedClient((path,init)=>fetch(path,{...init,headers:{...Object.fromEntries(new Headers(init.headers)),authorization:'Bearer desktop-token'}}));
      const source=bindVoiceSettingsSource(client,${JSON.stringify(input.opened)},value=>window.saved=value);
      window.source=source; window.received=[];
      window.connect=()=>{
        const channel=new MessageChannel(); window.port=channel.port1;
        const send=(type,payload)=>port.postMessage({v:1,dialogId:window.frameId,messageId:crypto.randomUUID(),type,payload});
        channel.port1.onmessage=async({data})=>{
          window.received.push(data.type);
          if(data.type==='ready')send('init',source.init);
          if(data.type==='candidate'){try{const result=await source.save(data.payload,new AbortController().signal);send(result.type,result.payload);}catch{window.failure=true;}}
        };
        document.querySelector('iframe').contentWindow.postMessage({type:'pi-kit:voice-settings-port',dialogId:window.frameId},'*',[channel.port2]);
        window.collect=()=>send('collect',{});
      };
    `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'browser',
    format: 'iife',
    write: false,
    tsconfig: resolve('../../tsconfig.base.json'),
  });
  const frameId = '596d1d12-b33c-4b92-bc7c-4e2d6d49a39e';
  const adapter = input.app.getHttpAdapter();
  adapter.get('/native-host.js', (_req: unknown, response: Response) =>
    response.type('application/javascript').send(host.outputFiles[0].text),
  );
  adapter.get('/native-parent', (_req: unknown, response: Response) =>
    response
      .type('html')
      .send(
        `<script>window.frameId=${JSON.stringify(frameId)};</script><script src="/native-host.js"></script><iframe sandbox="allow-scripts" src="/api/voice-settings/fake-editor/frame.html#${frameId}"></iframe>`,
      ),
  );
  input.serveFrame(document);
  const guard = resolve('../desktop/src/voice-settings-guard.ts').replaceAll('\\', '/');
  const entry = `
    import {app,BrowserWindow,session} from 'electron';
    import {VoiceSettingsGuard,configureVoiceSettingsConfinement} from ${JSON.stringify(guard)};
    configureVoiceSettingsConfinement(app.commandLine);
    const sleep=ms=>new Promise(r=>setTimeout(r,ms));
    const wait=async f=>{for(let i=0;i<150;i++){const value=await f();if(value)return value;await sleep(30);}throw Error('Probe timed out');};
    (async()=>{
      await app.whenReady();
      const guard=new VoiceSettingsGuard(()=>${JSON.stringify(input.url)});
      const win=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
      guard.attach(win.webContents);
      session.defaultSession.webRequest.onBeforeRequest((d,cb)=>cb({cancel:guard.blocksRequest(d)}));
      win.webContents.on('console-message',(_event,level,message)=>{if(level>=2)console.error('BROWSER',message);});
      await win.loadURL(${JSON.stringify(input.url + '/native-parent')});
      const frame=await wait(()=>win.webContents.mainFrame.frames.find(f=>f.url===${JSON.stringify(input.url + '/api/voice-settings/fake-editor/frame.html#' + frameId)}));
      if(!guard.confirm(win.webContents,win.webContents.mainFrame,'${frameId}','fake-editor'))throw Error('Frame rejected');
      await win.webContents.executeJavaScript('window.connect()');
      try { await wait(()=>frame.executeJavaScript('!!document.getElementById("model")')); }
      catch(error){console.error('INIT_STATE',await win.webContents.executeJavaScript('JSON.stringify({received:window.received,failure:window.failure})'),await frame.executeJavaScript('document.body.innerHTML'));throw error;}
      const required=await frame.executeJavaScript('document.getElementById("model").required && document.getElementById("voice").required');
      await frame.executeJavaScript('document.getElementById("model").value="one";document.getElementById("voice").value="high";document.getElementById("secret").value="native-private-value";');
      await win.webContents.executeJavaScript('window.collect()');
      const saved=await wait(()=>win.webContents.executeJavaScript('window.saved'));
      await wait(()=>frame.executeJavaScript('document.body.dataset.saved==="true"'));
      const cleared=await frame.executeJavaScript('document.getElementById("secret").value===""');
      await win.webContents.executeJavaScript('window.source.close()');
      console.log('CONFIG_PROBE_RESULT '+JSON.stringify({required,cleared,saved}));
      win.destroy();app.quit();
    })().catch(error=>{console.error(error);app.exit(1);});
  `;
  const outfile = join(input.directory, 'configuration-probe.cjs');
  await build({
    stdin: { contents: entry, resolveDir: process.cwd() },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  });
  const env = { ...process.env };
  delete env['ELECTRON_RUN_AS_NODE'];
  const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(require('electron') as string, [outfile], { env, windowsHide: true });
    let output = '';
    child.stdout.on('data', (bytes: Buffer) => {
      output += bytes.toString();
    });
    child.stderr.on('data', (bytes: Buffer) => {
      output += bytes.toString();
    });
    const timeout = setTimeout(() => child.kill(), 25_000);
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timeout);
      resolve({ code, output });
    });
  });
  const evidence = process.env['PI_KIT_CONFIG_EVIDENCE'];
  if (evidence) await writeFile(evidence, result.output);
  if (result.code !== 0) throw new Error(result.output);
  return JSON.parse(result.output.match(/CONFIG_PROBE_RESULT (.+)/)?.[1] ?? '{}') as unknown;
}
