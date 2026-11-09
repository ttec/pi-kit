import { randomUUID } from 'node:crypto';
import type { BrowserWindow, IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebFrameMain } from 'electron';

interface OrdinaryWindowHost {
  readonly rendererUrl: string;
  createWindow(): BrowserWindow;
  canRestore(): boolean;
}

interface TrayDocument {
  readonly frame: WebFrameMain;
  readonly challenge: string;
  listening: boolean;
}

interface OrdinaryWindow {
  readonly window: BrowserWindow;
  restoring: boolean;
  document?: TrayDocument;
  intent?: { threadId: string; timer: ReturnType<typeof setTimeout> };
}

/** Application and tray activation always target the ordinary shell. Fixed workbenches never register here. */
export class OrdinaryWindowRouter {
  private current?: OrdinaryWindow;
  private initialWindowRegistered = false;
  private readonly rendererDocumentUrl: string;

  constructor(private readonly host: OrdinaryWindowHost) {
    const renderer = new URL(host.rendererUrl);
    renderer.hash = '';
    this.rendererDocumentUrl = renderer.href;
  }

  registerWindow(window: BrowserWindow, restoring = false): OrdinaryWindow {
    const state: OrdinaryWindow = { window, restoring };
    this.current = state;
    this.initialWindowRegistered = true;
    const contents = window.webContents;
    contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) state.document = undefined;
    });
    contents.on('did-navigate', (_event, url) => {
      if (this.isRendererDocument(url)) {
        state.document = { frame: contents.mainFrame, challenge: randomUUID(), listening: false };
      }
    });
    window.once('closed', () => {
      this.clearIntent(state);
      if (this.current === state) this.current = undefined;
    });
    contents.once('render-process-gone', () => {
      if (!window.isDestroyed()) window.destroy();
    });
    return state;
  }

  registerIpc(ipc: IpcMain): void {
    ipc.handle('pi-kit:tray-listener-document', (event) => this.documentFor(event)?.challenge);
    ipc.on('pi-kit:tray-listener-ready', (event, challenge: unknown) => {
      const document = this.documentFor(event);
      if (!document || document.challenge !== challenge) return;
      document.listening = true;
      this.sendIntent();
    });
  }

  reveal(threadId?: string): void {
    if (!this.initialWindowRegistered || !this.host.canRestore()) return;
    const state = this.current && !this.current.window.isDestroyed() ? this.current : this.restore();
    if (threadId) {
      this.clearIntent(state);
      state.intent = { threadId, timer: setTimeout(() => this.clearIntent(state), 10_000) };
    }
    if (!state.restoring && !state.window.webContents.isLoadingMainFrame()) this.show(state.window);
    this.sendIntent();
  }

  private restore(): OrdinaryWindow {
    const window = this.host.createWindow();
    // Claim the replacement before loading, so concurrent activations share it.
    const state = this.registerWindow(window, true);
    void window.loadURL(this.host.rendererUrl).then(
      () => {
        state.restoring = false;
        if (this.current === state && !window.isDestroyed() && this.host.canRestore()) this.show(window);
      },
      () => {
        if (!window.isDestroyed()) window.destroy();
      },
    );
    return state;
  }

  private show(window: BrowserWindow): void {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  private documentFor(event: IpcMainEvent | IpcMainInvokeEvent): TrayDocument | undefined {
    const state = this.current;
    const frame = event.senderFrame;
    if (
      !state ||
      !frame ||
      frame.isDestroyed() ||
      frame.detached ||
      state.window.isDestroyed() ||
      state.window.webContents !== event.sender ||
      frame !== state.document?.frame ||
      frame !== event.sender.mainFrame ||
      frame.parent !== null ||
      !this.isRendererDocument(frame.url)
    )
      return undefined;
    return state.document;
  }

  private isRendererDocument(url: string): boolean {
    return url.split('#', 1)[0] === this.rendererDocumentUrl;
  }

  private sendIntent(): void {
    const state = this.current;
    if (!this.host.canRestore() || !state?.document?.listening || !state.intent) return;
    const { threadId } = state.intent;
    try {
      state.document.frame.send('pi-kit:tray-open-thread', threadId);
    } catch {
      // Chromium may dispose the frame before the main process observes the navigation.
      state.document = undefined;
      return;
    }
    this.clearIntent(state);
  }

  private clearIntent(state: OrdinaryWindow): void {
    clearTimeout(state.intent?.timer);
    state.intent = undefined;
  }
}
