import { afterAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { voiceSettingsDocument } from './voice-settings-assets';

const require = createRequire(import.meta.url);
const directories: string[] = [];
afterAll(async () => {
  await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
});

// Explicit integration probe: requires the Electron binary and a desktop display (or Xvfb on Linux).
describe.skipIf(process.env['PI_KIT_ELECTRON_PROBE'] !== '1')('real Electron credential-frame confinement', () => {
  it('delivers the real bundled parsers and prevents resource, navigation and popup egress', async () => {
    const { bundleVoiceSettingsRuntime } = require('../../voice-settings-build.cjs') as {
      bundleVoiceSettingsRuntime(): Promise<string>;
    };
    const runtime = await bundleVoiceSettingsRuntime();
    const document = voiceSettingsDocument(runtime, {
      resourceId: 'fixture',
      style: await readFile(resolve('../../plugins/pipecat/modular/editor.css'), 'utf8'),
      script: `window.rtcLocked = ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection','RTCIceTransport','RTCDtlsTransport','RTCSctpTransport'].every(name => { const d = Object.getOwnPropertyDescriptor(window,name); return d && d.value === undefined && !d.configurable && !d.writable; }); window.voiceSettingsEditor.onMessage(message => {
        if (message.type === 'init') { const input = document.createElement('input'); input.type = 'password'; input.id = 'key'; document.body.append(input); }
        if (message.type === 'collect') { const input = document.getElementById('key'); window.voiceSettingsEditor.send({ type: 'candidate', payload: {config: {profileId:'fixture'},secretChanges:{key:{action:'replace',value:input.value}}}}); input.value = ''; }
      });`,
    });
    const directory = await mkdtemp(join(tmpdir(), 'pi-kit-voice-settings-'));
    directories.push(directory);
    const dataPath = join(directory, 'document.json');
    await writeFile(dataPath, JSON.stringify(document));
    const guard = resolve('../desktop/src/voice-settings-guard.ts').replaceAll('\\', '/');
    const entry = `
      import { app, BrowserWindow, session } from 'electron';
      import { createServer } from 'node:http';
      import { readFileSync } from 'node:fs';
      import { VoiceSettingsGuard, configureVoiceSettingsConfinement } from ${JSON.stringify(guard)};
      configureVoiceSettingsConfinement(app.commandLine);
      const doc = JSON.parse(readFileSync(process.argv[2], 'utf8'));
      const dialogId = '6d36de21-24cb-4ac4-bc94-08f6a893a9bb';
      const leaks = []; let externalOpened = 0; let prevented = 0;
      let preconnects = 0;
      const sink = createServer(); sink.on('connection',socket=>{preconnects++;socket.destroy();});
      const server = createServer((req, res) => {
        if (req.url.startsWith('/leak') || req.url.startsWith('/redirect')) { leaks.push(req.url); res.writeHead(302, {Location:'/leak/redirected'}); res.end(); return; }
        if (req.url === '/api/voice-settings/fixture/frame.html') { res.setHeader('Content-Security-Policy',doc.csp); res.setHeader('X-DNS-Prefetch-Control','off'); res.setHeader('Content-Type','text/html'); res.end(doc.html); return; }
        res.setHeader('Content-Type','text/html');
        res.end('<html style="color-scheme:light"><script>window.received=[];window.addEventListener("message",e=>window.received.push(e.data));</script><iframe sandbox="allow-scripts" src="/api/voice-settings/fixture/frame.html#'+dialogId+'"></iframe>');
      });
      const sleep = ms => new Promise(r=>setTimeout(r,ms));
      const wait = async fn => { for(let i=0;i<100;i++){const result=await fn();if(result)return result;await sleep(30);}throw Error('Probe timed out'); };
      (async()=>{
        await app.whenReady(); await new Promise(r=>server.listen(0,'127.0.0.1',r));
        await new Promise(r=>sink.listen(0,'127.0.0.1',r));
        await session.defaultSession.netLog.startLogging(process.argv[3]);
        const origin='http://127.0.0.1:'+server.address().port;
        const confinement=new VoiceSettingsGuard(()=>origin);
        const win=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
        confinement.attach(win.webContents);
        session.defaultSession.webRequest.onBeforeRequest((d,cb)=>cb({cancel:confinement.blocksRequest(d)}));
        win.webContents.setWindowOpenHandler(()=>{if(!confinement.blocksPopups(win.webContents))externalOpened++;return {action:'deny'};});
        win.webContents.on('will-frame-navigate',d=>{if(d.defaultPrevented)prevented++;});
        await win.loadURL(origin+'/parent');
        const frame=await wait(()=>win.webContents.mainFrame.frames.find(f=>f.url===origin+'/api/voice-settings/fixture/frame.html#'+dialogId));
        if(!confinement.confirm(win.webContents,win.webContents.mainFrame,dialogId,'fixture'))throw Error('Main guard refused expected frame');
        await win.webContents.executeJavaScript("window.port=new MessageChannel();port.port1.onmessage=e=>received.push(e.data);document.querySelector('iframe').contentWindow.postMessage({type:'pi-kit:voice-settings-port',dialogId:'"+dialogId+"'},'*',[port.port2]);");
        await wait(()=>win.webContents.executeJavaScript('received.some(m=>m.type==="ready")'));
        const init={v:1,dialogId,messageId:crypto.randomUUID(),type:'init',payload:{pluginId:'fixture',uiLanguage:'de',configSchemaVersion:1,immutablePaths:[],secretStatus:{key:'present'},capabilities:['secretChanges'],scope:'voiceChat',mode:'create',values:{}}};
        await win.webContents.executeJavaScript('port.port1.postMessage('+JSON.stringify(init)+')');
        await wait(()=>frame.executeJavaScript('!!document.getElementById("key")'));
        const locale=await frame.executeJavaScript('document.documentElement.lang');
        const frameBackground=()=>frame.executeJavaScript('getComputedStyle(document.documentElement).backgroundColor');
        const light=await frameBackground();
        await win.webContents.executeJavaScript("document.documentElement.style.colorScheme='dark'");
        const dark=await wait(async()=>{const color=await frameBackground();return color!==light&&color;});
        const ordinary=await win.webContents.executeJavaScript("fetch('/ordinary').then(response=>response.ok)");
        const rtcLocked=await frame.executeJavaScript('window.rtcLocked');
        const freshRealmBlocked=await frame.executeJavaScript("(()=>{const child=document.createElement('iframe');document.body.append(child);try{return typeof child.contentWindow.RTCPeerConnection!=='function'}catch{return true}finally{child.remove()}})()");
        await frame.executeJavaScript("(()=>{const dns=document.createElement('link');dns.rel='dns-prefetch';dns.href='//replacement.voice-probe.invalid';document.head.append(dns);const preconnect=document.createElement('link');preconnect.rel='preconnect';preconnect.href='http://127.0.0.1:"+sink.address().port+"';document.head.append(preconnect)})()");
        await frame.executeJavaScript("document.getElementById('key').value='replacement-test-value'; fetch('"+origin+"/leak/fetch').catch(()=>{});new Image().src='"+origin+"/leak/image';try{navigator.sendBeacon('"+origin+"/leak/beacon','replacement-test-value')}catch{};window.open('"+origin+"/leak/popup');location.href='"+origin+"/redirect/replacement-test-value';");
        await sleep(1000);
        const alive=await frame.executeJavaScript('!!document.getElementById("key")');
        await win.webContents.executeJavaScript('port.port1.postMessage('+JSON.stringify({v:1,dialogId,messageId:crypto.randomUUID(),type:'collect',payload:{}})+')');
        await wait(()=>win.webContents.executeJavaScript('received.some(m=>m.type==="candidate")'));
        const cleared=await frame.executeJavaScript('document.getElementById("key").value === ""');
        await frame.executeJavaScript('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
        const escape=await wait(()=>win.webContents.executeJavaScript('received.some(m=>m.type==="pi-kit:voice-settings-dismiss")'));
        await win.webContents.executeJavaScript('document.querySelector("iframe").remove()');
        const restored=await wait(()=>!confinement.blocksPopups(win.webContents));
        await session.defaultSession.netLog.stopLogging();
        const netlog=JSON.parse(readFileSync(process.argv[3],'utf8'));
        const dnsTypes=new Set(Object.entries(netlog.constants.logEventTypes).filter(([name])=>/HOST_RESOLVER|DNS/.test(name)).map(([,value])=>value));
        const dnsEvents=netlog.events.filter(event=>dnsTypes.has(event.type)&&JSON.stringify(event).includes('replacement.voice-probe.invalid'));
        const dnsLookups=dnsEvents.length; console.log('DNS_EVENTS '+JSON.stringify(dnsEvents));
        console.log('PROBE_RESULT '+JSON.stringify({leaks,externalOpened,prevented,alive,cleared,locale,light,dark,escape,restored,rtcLocked,freshRealmBlocked,preconnects,dnsLookups,ordinary}));
        win.destroy();server.closeAllConnections();server.close();sink.close();app.exit(0);
      })().catch(error=>{console.error(error);server.close();app.exit(1)});
    `;
    const outfile = join(directory, 'probe.cjs');
    await build({
      stdin: { contents: entry, resolveDir: process.cwd() },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
    });
    const executable = require('electron') as string;
    const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const env = { ...process.env };
      delete env['ELECTRON_RUN_AS_NODE'];
      const child = spawn(executable, [outfile, dataPath, join(directory, 'netlog.json')], { windowsHide: true, env });
      let output = '';
      child.stdout.on('data', (bytes: Buffer) => {
        output += bytes.toString();
      });
      child.stderr.on('data', (bytes: Buffer) => {
        output += bytes.toString();
      });
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error(`Electron probe timed out: ${output}`));
      }, 25_000);
      child.on('error', reject);
      child.on('exit', (code) => {
        clearTimeout(timeout);
        resolve({ code, output });
      });
    });
    expect(result.code, result.output).toBe(0);
    const evidence = process.env['PI_KIT_ELECTRON_EVIDENCE'];
    if (evidence) {
      await copyFile(join(directory, 'netlog.json'), `${evidence}.netlog.json`);
      await writeFile(`${evidence}.result.log`, result.output);
    }
    const outcome = JSON.parse(result.output.match(/PROBE_RESULT (.+)/)?.[1] ?? '{}');
    expect(outcome, result.output).toMatchObject({
      leaks: [],
      externalOpened: 0,
      alive: true,
      cleared: true,
      locale: 'de',
      light: 'rgb(242, 243, 245)',
      dark: 'rgb(20, 20, 20)',
      escape: true,
      restored: true,
      rtcLocked: true,
      freshRealmBlocked: true,
      preconnects: 0,
      dnsLookups: 0,
      ordinary: true,
    });
    expect(outcome.prevented).toBeGreaterThan(0);
  }, 40_000);
});
