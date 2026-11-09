import type { BrowserWindow } from 'electron';

/** Tracks the app shells, separately from auxiliary native windows such as hidden browser hosts. */
export class ApplicationWindows {
  private readonly windows = new Set<BrowserWindow>();

  constructor(
    private readonly release: (window: BrowserWindow) => void,
    private readonly quit: () => void,
  ) {}

  track(window: BrowserWindow): void {
    this.windows.add(window);
    window.once('closed', () => {
      this.windows.delete(window);
      try {
        this.release(window);
      } finally {
        if (this.windows.size === 0) this.quit();
      }
    });
  }
}
