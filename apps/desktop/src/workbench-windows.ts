import {
  NativeWorkbenchBootstrapSchema,
  OpenWorkbenchRequestSchema,
  type NativeWorkbenchBootstrap,
} from '@pi-kit/protocol';
import type { BackendEndpoint } from '@pi-kit/service-host';
import type {
  BrowserWindow,
  IpcMain,
  IpcMainInvokeEvent,
  OnBeforeRequestListenerDetails,
  WebContents,
  WebFrameMain,
} from 'electron';
import { WorkbenchOwnerAuthority } from './workbench-owner';
import { mayRequestWorkbenchBackend, type WorkbenchRequestScope } from './workbench-requests';

interface ManagedDocument {
  readonly bootstrap?: NativeWorkbenchBootstrap;
  lifetime: AbortController;
  confirmed?: AbortController;
  pending?: { resolve(): void; abort(): void; startedNavigation: boolean };
}

interface WorkbenchWindowHost {
  readonly rendererUrl: string;
  endpoint(): BackendEndpoint | undefined;
  canOpen(contents: WebContents): boolean;
  createWindow(bootstrap: NativeWorkbenchBootstrap): BrowserWindow;
}

const OPEN_TIMEOUT_MS = 15_000;

/** Admission for native work documents. The host's normal app window and network protections still apply. */
export class WorkbenchWindows {
  private readonly documents = new WeakMap<WebContents, ManagedDocument>();
  private readonly shutdown = new AbortController();
  private readonly rendererUrl: string;

  constructor(private readonly host: WorkbenchWindowHost) {
    const renderer = new URL(host.rendererUrl);
    renderer.hash = '';
    this.rendererUrl = renderer.href;
  }

  registerWindow(window: BrowserWindow, bootstrap?: NativeWorkbenchBootstrap): void {
    const contents = window.webContents;
    const document: ManagedDocument = { bootstrap, lifetime: new AbortController() };
    this.documents.set(contents, document);
    contents.on('did-start-navigation', (navigation) => {
      if (!navigation.isMainFrame || navigation.isSameDocument) return;
      document.lifetime.abort();
      if (document.pending) {
        if (document.pending.startedNavigation) {
          document.pending.abort();
          return;
        }
        document.pending.startedNavigation = true;
      }
      document.lifetime = new AbortController();
    });
    contents.on('render-process-gone', () => document.lifetime.abort());
    window.once('closed', () => document.lifetime.abort());

    if (bootstrap) {
      const block = (event: Electron.Event) => {
        event.preventDefault();
        document.pending?.abort();
      };
      contents.on('will-navigate', (event) => {
        if (!this.isRendererDocument(event.url)) block(event);
      });
      contents.on('will-redirect', (event) => {
        if (event.isMainFrame && !this.isRendererDocument(event.url)) block(event);
      });
    }
  }

  registerIpc(ipc: Pick<IpcMain, 'handle'>): void {
    ipc.handle('pi-kit:workbench-bootstrap', (event) => this.source(event).bootstrap);
    ipc.handle('pi-kit:workbench-ready', (event, input: unknown) => {
      const document = this.source(event);
      const result = NativeWorkbenchBootstrapSchema.safeParse(input);
      const bootstrap = document.bootstrap;
      if (
        !bootstrap ||
        !result.success ||
        result.data.entryId !== bootstrap.entryId ||
        result.data.instanceId !== bootstrap.instanceId ||
        result.data.threadId !== bootstrap.threadId
      ) {
        document.pending?.abort();
        throw new Error('Workbench readiness did not match.');
      }
      document.confirmed = document.lifetime;
      document.pending?.resolve();
    });
    ipc.handle('pi-kit:open-workbench', (event, request: unknown) => this.open(event, request));
  }

  blocksBackendRequest(
    details: Pick<OnBeforeRequestListenerDetails, 'url' | 'method' | 'webContents' | 'frame'>,
    backendUrl: string,
  ): boolean {
    const document = this.currentDocument(details.webContents, details.frame);
    let scope: WorkbenchRequestScope | undefined;
    if (document) {
      const bootstrap = document.bootstrap;
      scope = bootstrap
        ? { remoteOwner: bootstrap.instanceId !== bootstrap.entryId ? bootstrap.instanceId : undefined }
        : 'ordinary';
    }
    return !mayRequestWorkbenchBackend(details.url, details.method, backendUrl, scope);
  }

  requireNativeBrowser(event: IpcMainInvokeEvent): void {
    if (this.source(event).bootstrap) throw new Error('Browser artifacts are available in the ordinary Pi-Kit window.');
  }

  stop(): void {
    this.shutdown.abort();
  }

  private isRendererDocument(href: string | undefined): boolean {
    if (!href) return false;
    return href.split('#', 1)[0] === this.rendererUrl;
  }

  private source(event: IpcMainInvokeEvent): ManagedDocument {
    const document = this.currentDocument(event.sender, event.senderFrame);
    if (!document) throw new Error('Workbench access is unavailable.');
    return document;
  }

  private currentDocument(sender: WebContents | undefined, senderFrame: WebFrameMain | null | undefined) {
    const document = sender && this.documents.get(sender);
    if (
      !sender ||
      !document ||
      sender.isDestroyed() ||
      !senderFrame ||
      senderFrame !== sender.mainFrame ||
      senderFrame.parent !== null ||
      !this.isRendererDocument(senderFrame.url) ||
      document.lifetime.signal.aborted ||
      this.shutdown.signal.aborted
    )
      return undefined;
    return document;
  }

  private async open(event: IpcMainInvokeEvent, request: unknown): Promise<void> {
    let destination: BrowserWindow | undefined;
    try {
      const { lifetime } = this.source(event);
      const ref = OpenWorkbenchRequestSchema.parse(request);
      const senderUrl = event.senderFrame?.url;
      const endpoint = this.host.endpoint();
      if (!endpoint) throw new Error('The entry backend is unavailable.');
      const authority = new WorkbenchOwnerAuthority(endpoint);
      const signal = AbortSignal.any([lifetime.signal, this.shutdown.signal, AbortSignal.timeout(OPEN_TIMEOUT_MS)]);
      const assertSource = () => {
        signal.throwIfAborted();
        if (
          this.source(event).lifetime !== lifetime ||
          event.sender.isLoadingMainFrame() ||
          event.senderFrame?.url !== senderUrl ||
          this.host.endpoint() !== endpoint ||
          !this.host.canOpen(event.sender)
        )
          throw new Error('The originating app document changed.');
      };

      assertSource();
      const admission = await authority.verify(ref, signal);
      assertSource();
      destination = this.host.createWindow(admission.bootstrap);
      const window = destination;
      const document = this.documents.get(window.webContents);
      if (!document) throw new Error('The workbench window was not registered.');
      const destinationLifetime = new AbortController();
      const ready = new Promise<void>((resolve) => {
        document.pending = {
          resolve,
          abort: () => destinationLifetime.abort(),
          startedNavigation: false,
        };
      });
      const loadSignal = AbortSignal.any([signal, destinationLifetime.signal]);
      let removeAbortListener: (() => void) | undefined;
      const interrupted = new Promise<never>((_resolve, reject) => {
        const abort = () => reject(new Error('The workbench did not finish loading.'));
        loadSignal.addEventListener('abort', abort, { once: true });
        removeAbortListener = () => loadSignal.removeEventListener('abort', abort);
      });
      const failed = () => destinationLifetime.abort();
      window.webContents.once('render-process-gone', failed);
      window.once('closed', failed);
      try {
        // Start loading the trusted URL and wait for the actual authenticated renderer bootstrap independently.
        const load = window.loadURL(this.rendererUrl);
        await Promise.race([Promise.all([load, ready]), interrupted]);
        assertSource();
        await authority.verify(ref, loadSignal, admission.owner);
        assertSource();
        loadSignal.throwIfAborted();
        if (
          window.isDestroyed() ||
          document.confirmed !== document.lifetime ||
          document.lifetime.signal.aborted ||
          window.webContents.isLoadingMainFrame() ||
          !this.isRendererDocument(window.webContents.getURL())
        )
          throw new Error('The workbench document did not load.');
        window.show();
      } finally {
        document.pending = undefined;
        removeAbortListener?.();
        window.removeListener('closed', failed);
        if (!window.isDestroyed()) window.webContents.removeListener('render-process-gone', failed);
      }
    } catch {
      if (destination && !destination.isDestroyed()) destination.destroy();
      throw new Error('The work chat could not be opened.');
    }
  }
}
