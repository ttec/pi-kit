import { app, BrowserWindow, ipcMain, session } from 'electron';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  BrowserOperationError,
  BrowserViewportSchema,
  isReviewedRemoteApi,
  type NativeWorkbenchBootstrap,
  type ThreadSummary,
} from '@pi-kit/protocol';
import { APP_ORIGIN, APP_SCHEME, registerAppScheme, serveRenderer } from '../src/app-protocol';
import { ApplicationWindows } from '../src/application-windows';
import { BrowserArtifacts } from '../src/browser';
import { mayAuthorizeAppRequest, voiceAudioWebSocketUrl } from '../src/voice-audio-requests';
import { configureVoiceSettingsConfinement, VoiceSettingsGuard } from '../src/voice-settings-guard';
import { WorkbenchWindows } from '../src/workbench-windows';
import { OrdinaryWindowRouter } from '../src/ordinary-window';

const sourceId = '11111111-1111-4111-8111-111111111111';
const remoteId = '22222222-2222-4222-8222-222222222222';
const unknownId = '33333333-3333-4333-8333-333333333333';
const pairId = '44444444-4444-4444-8444-444444444444';
const targetId = 'shared-work';
const queuedTrayId = 'queued-tray-work';
const target = { instanceId: remoteId, threadId: targetId };
const marker = { session: 'voice-A', target: 'original', streaming: true };
const rendererUrl = `${APP_ORIGIN}/`;
const remotePrefix = `/api/instances/${remoteId}/proxy`;
const token = randomUUID();
let paired = true;
let revokeBeforeWindow = false;
let revokeBeforeShow = false;
let nativeDirectoryReads = 0;
let holdFinalAuthority = false;
let finalAuthorityGate: PromiseWithResolvers<void> | undefined;
let holdRendererIdentity = false;
let trustRemote = false;
let holdOrdinaryThreads = false;
let ordinaryThreadsGate: PromiseWithResolvers<void> | undefined;
let heldIdentity: PromiseWithResolvers<void> | undefined;
let trustDecision: unknown;
const authenticatedPaths: string[] = [];
const controllerWrites: string[] = [];

function identity(owner: string) {
  return { instanceId: owner, protocolVersion: 1, name: owner === sourceId ? 'Entry' : 'Peer' };
}

function project(owner: string) {
  return {
    instanceId: owner,
    cwd: owner === sourceId ? '/entry-project' : '/remote-project',
    name: owner === sourceId ? 'Entry project' : 'Remote project',
    lastOpenedAt: 0,
    threadCount: 1,
    collapsed: false,
    hidden: false,
    attendant: false,
    agents: false,
    branch: null,
  };
}

function thread(owner: string): ThreadSummary {
  return {
    instanceId: owner,
    id: targetId,
    cwd: project(owner).cwd,
    title: owner === sourceId ? 'Original work chat' : 'Remote work chat',
    preview: null,
    pinned: false,
    archived: false,
    origin: 'app',
    messageCount: 0,
    running: false,
    waiting: false,
    lastRun: null,
    parentThreadId: null,
    forkCount: 0,
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: null,
    state: {
      activity: 'idle',
      context: null,
      unread: false,
      unseen: false,
      cli: false,
      lastRun: null,
      question: null,
      summary: null,
      suggestions: [],
      outcome: null,
      draft: null,
    },
  };
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (request.headers.origin === APP_ORIGIN) response.setHeader('Access-Control-Allow-Origin', APP_ORIGIN);
  if (request.method === 'OPTIONS') {
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', request.headers['access-control-request-headers'] ?? '*');
    response.writeHead(204).end();
    return;
  }
  if (request.headers.authorization !== `Bearer ${token}`) {
    json(response, {}, 401);
    return;
  }
  const renderer = request.headers.origin === APP_ORIGIN;
  if (renderer) authenticatedPaths.push(path);
  if (path === '/api/instances') {
    if ((revokeBeforeShow || holdFinalAuthority) && !renderer && ++nativeDirectoryReads === 4) {
      if (revokeBeforeShow) paired = false;
      else {
        finalAuthorityGate = Promise.withResolvers<void>();
        await finalAuthorityGate.promise;
      }
    }
    json(response, {
      self: identity(sourceId),
      keyInitialized: true,
      peers: [
        {
          peerId: remoteId,
          pairId,
          name: 'Peer',
          origin: 'https://paired.fixture.ts.net',
          fingerprint: 'a'.repeat(43),
          state: paired ? 'active' : 'revoked',
          allowRelay: false,
          remoteAllowRelay: false,
          sharedWithPhones: false,
          unpairPending: false,
        },
      ],
      requests: [],
    });
    return;
  }
  const remote = path.startsWith(remotePrefix + '/');
  const owner = remote ? remoteId : sourceId;
  if (remote && !paired) {
    json(response, {}, 403);
    return;
  }
  switch (remote ? path.slice(remotePrefix.length) : path) {
    case '/api/threads/' + targetId + '/browser':
    case '/api/threads/' + targetId + '/browser/action':
      json(response, { artifactAuthority: owner });
      return;
    case '/api/copilotkit/agent/pi/run':
      json(
        response,
        { runOwner: owner },
        remote && isReviewedRemoteApi('/api/copilotkit/agent/pi/run', 'POST') ? 200 : 403,
      );
      return;
    case '/api/instance':
      if (remote && renderer && holdRendererIdentity) {
        heldIdentity = Promise.withResolvers<void>();
        await heldIdentity.promise;
      }
      json(response, identity(owner));
      return;
    case '/api/threads':
      if (renderer && !remote && holdOrdinaryThreads) {
        ordinaryThreadsGate ??= Promise.withResolvers<void>();
        await ordinaryThreadsGate.promise;
      }
      json(response, [
        thread(owner),
        ...(!remote ? [{ ...thread(owner), id: queuedTrayId, title: 'Queued tray work' }] : []),
      ]);
      if (remote && !renderer && revokeBeforeWindow) paired = false;
      return;
    case '/api/workspaces':
      json(response, [project(owner)]);
      return;
    case '/api/settings':
      json(response, remote ? {} : { thread: targetId, workspace: project(owner).cwd });
      return;
    case '/api/threads/' + targetId:
      json(response, { ...thread(owner), sessionPath: '/fixture/session.jsonl' });
      return;
    case '/api/workspaces/' + encodeURIComponent(project(owner).cwd) + '/trust': {
      if (request.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        trustDecision = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      }
      json(response, {
        cwd: project(owner).cwd,
        hasResources: remote && trustRemote,
        status: remote && trustRemote && request.method !== 'POST' ? 'ask' : 'untrusted',
        source: 'none',
        resources: [],
        reopened: 0,
        running: 0,
      });
      return;
    }
    default:
      json(response, {}, 404);
  }
}

const server = createServer((request, response) => {
  void route(request, response).catch(() => {
    if (!response.headersSent) json(response, {}, 500);
    else response.destroy();
  });
});
let backgroundRequestSeen = false;
const projectServer = createServer((request, response) => {
  if (request.url === '/background') {
    backgroundRequestSeen = true;
    return;
  }
  response.setHeader('Content-Type', 'text/html');
  response.end('<!doctype html><title>Scratch project</title><h1>Scratch project browser</h1>');
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}.`);
    await sleep(20);
  }
}

function ask(window: BrowserWindow, value: unknown): Promise<string> {
  return window.webContents.executeJavaScript(
    `window.piKit.openWorkbench(${JSON.stringify(value)}).then(() => 'open', () => 'rejected')`,
  ) as Promise<string>;
}

async function main(): Promise<void> {
  app.setPath('userData', join(process.cwd(), 'profile'));
  registerAppScheme();
  app.commandLine.appendSwitch('disable-background-networking');
  configureVoiceSettingsConfinement(app.commandLine);
  await app.whenReady();
  await Promise.all([
    new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)),
    new Promise<void>((resolve) => projectServer.listen(0, '127.0.0.1', resolve)),
  ]);
  const port = (server.address() as AddressInfo).port;
  const endpoint = { port, url: `http://127.0.0.1:${port}`, token };
  const projectUrl = `http://127.0.0.1:${(projectServer.address() as AddressInfo).port}`;
  const browserArtifacts = new BrowserArtifacts(() => [APP_ORIGIN, endpoint.url], 8, 5000);
  const applicationWindows = new ApplicationWindows(
    (window) => browserArtifacts.closeWindow(window),
    () => app.quit(),
  );
  const shutdown = { disposals: 0, fallback: undefined as BrowserWindow | undefined, fallbackWasAliveAtQuit: false };
  app.on('window-all-closed', () => undefined);
  app.on('before-quit', (event) => {
    event.preventDefault();
    shutdown.disposals++;
    shutdown.fallbackWasAliveAtQuit = shutdown.fallback?.isDestroyed() === false;
    browserArtifacts.dispose();
  });
  const guard = new VoiceSettingsGuard(() => endpoint.url);
  const windows: BrowserWindow[] = [];
  const latestWindow = () => {
    const window = windows.at(-1);
    assert.ok(window, 'Expected a managed workbench window');
    return window;
  };
  const workbenches = new WorkbenchWindows({
    rendererUrl,
    endpoint: () => endpoint,
    canOpen: (contents) => !guard.blocksPopups(contents),
    createWindow,
  });
  const ordinary = new OrdinaryWindowRouter({
    rendererUrl,
    createWindow,
    canRestore: () => true,
  });
  const artifactViewport = { x: 24, y: 48, width: 400, height: 300 };

  async function verifyArtifactAuthority(
    source: BrowserWindow,
    secondary: BrowserWindow,
    checkRenderedPage = true,
  ): Promise<void> {
    const callViewport = (window: BrowserWindow, owner: string) =>
      window.webContents.executeJavaScript(
        `window.piKit.setBrowserViewport(${JSON.stringify({ threadId: targetId, owner, bounds: artifactViewport })})
        .then(() => 'allowed', () => 'refused')`,
      );
    const backendCall = (window: BrowserWindow, path: string, method = 'GET') =>
      window.webContents.executeJavaScript(
        `fetch(${JSON.stringify(endpoint.url + path)}, { method: ${JSON.stringify(method)},
        ...(${JSON.stringify(method)} === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {})
      }).then(response => response.json(), () => 'refused')`,
      );
    assert.equal(await callViewport(source, 'source'), 'allowed');
    if (checkRenderedPage) {
      assert.equal(
        (await browserArtifacts.run(targetId, { action: 'navigate', url: projectUrl + '/old' })).state.open,
        true,
      );
    }
    const acceptedViewportCount = acceptedViewports.length;
    const browserRoute = '/api/threads/' + targetId + '/browser';
    assert.deepEqual(await backendCall(source, browserRoute), { artifactAuthority: sourceId });
    assert.equal(await callViewport(secondary, 'secondary'), 'refused');
    assert.equal(
      await secondary.webContents.executeJavaScript(
        "window.piKit.setBrowserLocalCertificates(true).then(() => 'allowed', () => 'refused')",
      ),
      'refused',
    );
    const forbiddenRequests = [
      browserRoute,
      '/API/THREADS/' + targetId + '/BROWSER/',
      '/api/threads/' + targetId + '/%2e/%62rowser',
      '/api/instances/' + remoteId + '/threads/' + targetId + '/browser?other=1',
      '/api/instances/' + sourceId + '/proxy' + browserRoute,
    ];
    const requestsBefore = authenticatedPaths.length;
    for (const path of forbiddenRequests) assert.equal(await backendCall(secondary, path), 'refused');
    assert.equal(await backendCall(secondary, '/api/copilotkit/agent/pi/run', 'POST'), 'refused');
    assert.ok(
      !authenticatedPaths
        .slice(requestsBefore)
        .some((path) => path.toLowerCase().includes('/browser') || path === '/api/copilotkit/agent/pi/run'),
    );
    assert.deepEqual(await backendCall(secondary, remotePrefix + '/api/copilotkit/agent/pi/run?test=1', 'POST'), {
      runOwner: remoteId,
    });
    assert.ok(acceptedViewports.some(({ window, threadId }) => window === source && threadId === targetId));
    assert.equal(acceptedViewports.length, acceptedViewportCount);
    assert.ok(!acceptedViewports.some(({ window }) => window === secondary));
    if (checkRenderedPage) assert.equal(browserArtifacts.state(targetId).url, projectUrl + '/old');
    console.log('WORKBENCH_ARTIFACT_AUTHORITY_OK');
  }

  const acceptedViewports: { window: BrowserWindow; threadId: string }[] = [];
  const readyTrayWindows = new Set<number>();
  const workbenchReadiness = new Map<number, number>();

  function createWindow(bootstrap?: NativeWorkbenchBootstrap) {
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: join(process.cwd(), 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    windows.push(window);
    workbenches.registerWindow(window, bootstrap);
    guard.attach(window.webContents);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    applicationWindows.track(window);
    return window;
  }

  workbenches.registerIpc({
    handle: (channel, listener) =>
      ipcMain.handle(channel, (event, ...args) => {
        const result = listener(event, ...args);
        if (channel === 'pi-kit:workbench-ready') {
          const sender = event.sender.id;
          workbenchReadiness.set(sender, (workbenchReadiness.get(sender) ?? 0) + 1);
        }
        return result;
      }),
  });
  ordinary.registerIpc(ipcMain);
  ipcMain.on('pi-kit:tray-listener-ready', (event) => readyTrayWindows.add(event.sender.id));
  ipcMain.handle('pi-kit:backend-url', () => endpoint.url);
  ipcMain.handle('pi-kit:ui-storage-get', () => ({}));
  ipcMain.handle('pi-kit:ui-storage-set', (_event, key: string) => controllerWrites.push(key));
  ipcMain.handle('pi-kit:omarchy-theme', () => undefined);
  ipcMain.handle('pi-kit:theme-source', () => undefined);
  ipcMain.handle('pi-kit:tray-threads', () => undefined);
  ipcMain.handle('pi-kit:browser-local-certificates', (event, enabled: unknown) => {
    workbenches.requireNativeBrowser(event);
    assert.equal(typeof enabled, 'boolean');
    browserArtifacts.setAllowInvalidLocalCertificates(enabled === true);
  });
  ipcMain.handle('pi-kit:browser-viewport', (event, value: unknown) => {
    workbenches.requireNativeBrowser(event);
    const window = BrowserWindow.fromWebContents(event.sender);
    assert.ok(window);
    const viewport = BrowserViewportSchema.parse(value);
    acceptedViewports.push({ window, threadId: viewport.threadId });
    browserArtifacts.layout(window, viewport);
  });
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const network = /^(?:https?|wss?):/.test(details.url);
    const loopback = [endpoint.url, projectUrl].some((origin) => details.url.startsWith(origin + '/'));
    callback({
      cancel:
        (network && !loopback) ||
        guard.blocksRequest(details) ||
        workbenches.blocksBackendRequest(details, endpoint.url),
    });
  });
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [`${endpoint.url}/*`, voiceAudioWebSocketUrl(endpoint.url)] },
    (details, callback) => {
      if (workbenches.blocksBackendRequest(details, endpoint.url)) {
        callback({ cancel: true });
        return;
      }
      if (mayAuthorizeAppRequest(details, endpoint.url, APP_ORIGIN))
        details.requestHeaders['Authorization'] = `Bearer ${token}`;
      callback({ requestHeaders: details.requestHeaders });
    },
  );
  serveRenderer(process.argv[2], endpoint.url);
  ordinary.reveal();
  ordinary.reveal(queuedTrayId);
  assert.equal(windows.length, 0, 'Activation before boot registration must not create an ordinary window');
  const source = createWindow();
  ordinary.registerWindow(source);
  assert.equal(windows.length, 1);
  await source.loadURL(rendererUrl);
  if (process.env['PI_KIT_ARTIFACT_SAFETY_ONLY'] === '1') {
    const secondary = createWindow({ ...target, entryId: sourceId });
    await secondary.loadURL(rendererUrl);
    await until(
      () => authenticatedPaths.includes(remotePrefix + '/api/threads'),
      'authenticated remote workbench thread load',
    );
    await verifyArtifactAuthority(source, secondary, false);
    secondary.destroy();
    assert.equal(source.isDestroyed(), false);
    source.destroy();
    return;
  }
  await until(
    () =>
      source.webContents.executeJavaScript(
        "document.querySelector('.pk-header h1')?.textContent?.trim() === 'Original work chat'",
      ),
    'original work selection',
  );
  await source.webContents.executeJavaScript(`window.workbenchProbeMarker = ${JSON.stringify(marker)}`);
  const originalUrl = source.webContents.getURL();
  const originalWrites = controllerWrites.filter((key) => key === 'pi-kit.workbench-ref.v1').length;

  assert.equal(await ask(source, { ...target, url: 'https://arbitrary.invalid/' }), 'rejected');
  assert.equal(await ask(source, { ...target, instanceId: unknownId }), 'rejected');
  assert.equal(await ask(source, { ...target, threadId: '' }), 'rejected');
  assert.equal(await ask(source, { ...target, threadId: 'missing-work' }), 'rejected');
  assert.equal(windows.length, 1);

  // Use a scratch session to attempt IPC from a same-URL child. The real app's CSP would also block this frame.
  const childSession = session.fromPartition('workbench-child-ipc-probe');
  childSession.protocol.handle(
    APP_SCHEME,
    () =>
      new Response(
        `<script>if (top === self) { addEventListener('DOMContentLoaded', () => {
      const child = document.createElement('iframe'); child.src = '/#child'; document.body.append(child);
    }); }</script>`,
        { headers: { 'Content-Type': 'text/html' } },
      ),
  );
  const childHost = new BrowserWindow({
    show: false,
    webPreferences: {
      session: childSession,
      preload: join(process.cwd(), 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegrationInSubFrames: true,
    },
  });
  await childHost.loadURL(rendererUrl);
  assert.equal(await ask(childHost, target), 'rejected'); // The top frame has a trusted URL but is unmanaged.
  workbenches.registerWindow(childHost);
  const child = await until(
    () => childHost.webContents.mainFrame.frames.find((frame) => frame.url === rendererUrl + '#child'),
    'child frame',
  );
  assert.equal(
    await child.executeJavaScript(
      `window.piKit.openWorkbench(${JSON.stringify(target)}).then(() => 'open', () => 'rejected')`,
    ),
    'rejected',
  );
  assert.equal(windows.length, 1);
  childHost.destroy();

  revokeBeforeWindow = true;
  assert.equal(await ask(source, target), 'rejected');
  assert.equal(windows.length, 1);
  revokeBeforeWindow = false;
  paired = true;
  console.log('WORKBENCH_ADMISSION_REJECTIONS_OK');

  holdRendererIdentity = true;
  const opening = ask(source, target);
  const readyGate = await until(() => heldIdentity, 'destination identity request');
  const destination = latestWindow();
  assert.notEqual(destination.webContents.id, source.webContents.id);
  assert.equal(destination.isVisible(), false);
  ordinary.reveal();
  await until(() => source.isVisible(), 'ordinary app activation while the workbench is pending');
  assert.equal(destination.isVisible(), false);
  holdRendererIdentity = false;
  readyGate.resolve();
  assert.equal(await opening, 'open');
  await until(() => destination.isVisible(), 'native workbench visibility');
  assert.equal(destination.webContents.getURL(), rendererUrl);
  assert.equal(
    await destination.webContents.executeJavaScript("document.querySelector('.pk-header h1')?.textContent?.trim()"),
    'Remote work chat',
  );
  assert.ok(authenticatedPaths.includes(remotePrefix + '/api/instance'));
  assert.ok(authenticatedPaths.includes(remotePrefix + '/api/threads'));
  const visible = await destination.webContents.executeJavaScript(
    'Promise.all([location.href, window.piKit.getWorkbenchBootstrap(), JSON.stringify(localStorage), Object.keys(window.piKit)])',
  );
  assert.deepEqual(visible[1], { ...target, entryId: sourceId });
  assert.ok(!JSON.stringify(visible).includes(token));
  assert.equal(controllerWrites.filter((key) => key === 'pi-kit.workbench-ref.v1').length, originalWrites);
  assert.deepEqual(await source.webContents.executeJavaScript('window.workbenchProbeMarker'), marker);
  assert.equal(source.webContents.getURL(), originalUrl);
  await destination.webContents.executeJavaScript(
    `location.hash = 'workbench=' + encodeURIComponent(${JSON.stringify(
      JSON.stringify({
        instanceId: sourceId,
        threadId: targetId,
      }),
    )}); void 0`,
  );
  const reloaded = once(destination.webContents, 'did-finish-load');
  destination.webContents.reload();
  await reloaded;
  await until(
    () =>
      destination.webContents
        .executeJavaScript("document.querySelector('.pk-header h1')?.textContent?.trim() === 'Remote work chat'")
        .catch(() => false),
    'the pinned remote selection after a forged fragment and reload',
  );
  destination.destroy();
  console.log('WORKBENCH_PINNED_RENDERER_OK');

  heldIdentity = undefined;
  holdRendererIdentity = true;
  const blocked = ask(source, target);
  const blockedGate = await until(() => heldIdentity, 'blocked navigation fixture');
  const blockedWindow = latestWindow();
  await blockedWindow.webContents.executeJavaScript("location.href = 'https://arbitrary.invalid/'; void 0");
  blockedGate.resolve();
  holdRendererIdentity = false;
  assert.equal(await blocked, 'rejected');
  assert.equal(blockedWindow.isDestroyed(), true);

  heldIdentity = undefined;
  holdRendererIdentity = true;
  const rejectedReady = ask(source, target);
  const rejectedGate = await until(() => heldIdentity, 'mismatched readiness fixture');
  const rejectedWindow = latestWindow();
  void rejectedWindow.webContents
    .executeJavaScript(
      `window.piKit.confirmWorkbenchReady(${JSON.stringify({ ...target, entryId: sourceId, threadId: 'wrong' })})`,
    )
    .catch(() => undefined);
  assert.equal(await rejectedReady, 'rejected');
  holdRendererIdentity = false;
  rejectedGate.resolve();
  assert.equal(rejectedWindow.isDestroyed(), true);

  revokeBeforeShow = true;
  assert.equal(await ask(source, target), 'rejected');
  assert.equal(nativeDirectoryReads, 4);
  assert.equal(latestWindow().isDestroyed(), true);
  revokeBeforeShow = false;
  paired = true;

  nativeDirectoryReads = 0;
  holdFinalAuthority = true;
  const successor = ask(source, target);
  const finalGate = await until(() => finalAuthorityGate, 'final authority read after the initial renderer was ready');
  const pendingDestination = latestWindow();
  const pendingId = pendingDestination.webContents.id;
  assert.equal(pendingDestination.isVisible(), false);
  assert.equal(workbenchReadiness.get(pendingId), 1);
  pendingDestination.webContents.reload();
  await until(
    () => pendingDestination.isDestroyed() || workbenchReadiness.get(pendingId) === 2,
    'pending destruction or confirmation from the successor renderer after reload',
  );
  holdFinalAuthority = false;
  finalGate.resolve();
  assert.equal(await successor, 'rejected', 'Reload during final authority must not reveal a successor document');
  assert.equal(pendingDestination.isDestroyed(), true);

  heldIdentity = undefined;
  holdRendererIdentity = true;
  const unready = ask(source, target);
  const unreadyGate = await until(() => heldIdentity, 'unready destination fixture');
  const unreadyWindow = latestWindow();
  assert.equal(await unready, 'rejected');
  assert.equal(unreadyWindow.isDestroyed(), true);
  holdRendererIdentity = false;
  unreadyGate.resolve();
  console.log('WORKBENCH_PENDING_CLEANUP_OK');

  trustRemote = true;
  assert.equal(await ask(source, target), 'open');
  const trustWindow = latestWindow();
  await until(() => trustWindow.isVisible(), 'workbench visibility with a trust prompt');
  await until(
    () => trustWindow.webContents.executeJavaScript("!!document.querySelector('pk-trust-dialog dialog')"),
    'first project trust prompt',
  );
  assert.notEqual(
    await trustWindow.webContents.executeJavaScript("document.querySelector('.pk-header h1')?.textContent?.trim()"),
    'Remote work chat',
  );
  await trustWindow.webContents.executeJavaScript("document.querySelector('pk-trust-dialog button').click()");
  await until(
    () =>
      trustWindow.webContents.executeJavaScript(
        "document.querySelector('.pk-header h1')?.textContent?.trim() === 'Remote work chat'",
      ),
    'intended work selection after skipping trust',
  );
  assert.deepEqual(trustDecision, { decision: 'skip' });
  assert.deepEqual(await source.webContents.executeJavaScript('window.workbenchProbeMarker'), marker);
  trustWindow.destroy();
  trustRemote = false;
  console.log('WORKBENCH_PROJECT_TRUST_OK');

  heldIdentity = undefined;
  holdRendererIdentity = true;
  void ask(source, target).catch(() => undefined);
  const retiringGate = await until(() => heldIdentity, 'source retirement fixture');
  const retiredDestination = latestWindow();
  source.webContents.reload();
  holdRendererIdentity = false;
  retiringGate.resolve();
  await until(() => retiredDestination.isDestroyed(), 'orphan cleanup after source reload');
  await until(
    () =>
      !source.webContents.isLoadingMainFrame() &&
      source.webContents
        .executeJavaScript("document.querySelector('.pk-header h1')?.textContent?.trim() === 'Original work chat'")
        .catch(() => false),
    'ordinary source after reload',
  );

  assert.equal(await ask(source, target), 'open');
  const survivor = latestWindow();
  await until(() => survivor.isVisible(), 'managed workbench surviving its ordinary source');
  const ordinaryBrowserId = targetId;
  const unembeddedBrowserId = 'unembedded-browser-fixture';
  const viewport = { x: 24, y: 48, width: 400, height: 300 };
  await verifyArtifactAuthority(source, survivor);

  const beforeHide = new Set(BrowserWindow.getAllWindows());
  browserArtifacts.layout(source, { threadId: ordinaryBrowserId, owner: 'source', bounds: null });
  const oldFallback = BrowserWindow.getAllWindows().find((window) => !beforeHide.has(window));
  assert.ok(oldFallback, 'Expected a hidden fallback for the ordinary browser page');
  source.destroy();
  assert.equal(browserArtifacts.state(ordinaryBrowserId).open, false);
  assert.equal(oldFallback.isDestroyed(), true);
  assert.equal(shutdown.disposals, 0);
  const countBeforeRestore = windows.length;
  holdOrdinaryThreads = true;
  ordinary.reveal();
  const replacement = latestWindow();
  ordinary.reveal('superseded-tray-work');
  ordinary.reveal(queuedTrayId);
  ordinary.reveal();
  assert.equal(windows.length, countBeforeRestore + 1);
  assert.notEqual(replacement.id, survivor.id);
  const catalogGate = await until(() => ordinaryThreadsGate, 'replacement ordinary catalog request');
  await until(() => readyTrayWindows.has(replacement.webContents.id), 'replacement tray listener before catalog');
  assert.equal(
    await survivor.webContents.executeJavaScript("document.querySelector('.pk-header h1')?.textContent?.trim()"),
    'Remote work chat',
  );
  assert.notEqual(
    await replacement.webContents.executeJavaScript("document.querySelector('.pk-header h1')?.textContent?.trim()"),
    'Queued tray work',
  );
  holdOrdinaryThreads = false;
  catalogGate.resolve();
  await until(
    () =>
      replacement.webContents.executeJavaScript(
        "document.querySelector('.pk-header h1')?.textContent?.trim() === 'Queued tray work'",
      ),
    'queued thread selected through the replacement ordinary sidebar',
  );
  await until(() => replacement.isVisible(), 'replacement ordinary app window');
  browserArtifacts.layout(replacement, { threadId: ordinaryBrowserId, owner: 'replacement', bounds: viewport });
  console.log('WORKBENCH_RESTORED_BROWSER_ACTION');
  const freshPage = await browserArtifacts.run(ordinaryBrowserId, { action: 'navigate', url: projectUrl + '/fresh' });
  assert.equal(freshPage.state.url, projectUrl + '/fresh');
  const freshAction = await browserArtifacts.run(ordinaryBrowserId, {
    action: 'evaluate',
    code: 'document.querySelector("h1").textContent',
  });
  assert.equal(freshAction.text, '"Scratch project browser"');
  survivor.destroy();
  assert.equal(browserArtifacts.state(ordinaryBrowserId).open, true);
  assert.equal(shutdown.disposals, 0);
  console.log('WORKBENCH_ORDINARY_RESTORATION_OK');

  const beforeBackgroundPage = new Set(BrowserWindow.getAllWindows());
  const backgroundAction = browserArtifacts
    .run(unembeddedBrowserId, {
      action: 'navigate',
      url: projectUrl + '/background',
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  const shutdownFallback = await until(
    () => backgroundRequestSeen && BrowserWindow.getAllWindows().find((window) => !beforeBackgroundPage.has(window)),
    'process-owned hidden fallback with a pending navigation',
  );
  shutdown.fallback = shutdownFallback;
  assert.equal(shutdownFallback.isVisible(), false);
  replacement.destroy();
  await until(() => shutdown.disposals === 1 && shutdownFallback.isDestroyed(), 'last app-window terminal cleanup');
  assert.equal(shutdown.fallbackWasAliveAtQuit, true);
  assert.equal(browserArtifacts.state(unembeddedBrowserId).open, false);
  const backgroundError = await backgroundAction;
  assert.ok(backgroundError instanceof BrowserOperationError);
  assert.equal(backgroundError.code, 'unavailable');
  console.log('WORKBENCH_BROWSER_LIFETIME_OK');
}

void main().then(
  () => {
    console.log('WORKBENCH_PROBE_OK');
    server.closeAllConnections();
    projectServer.closeAllConnections();
    app.exit(0);
  },
  (error: unknown) => {
    console.error(error);
    server.closeAllConnections();
    projectServer.closeAllConnections();
    app.exit(1);
  },
);
