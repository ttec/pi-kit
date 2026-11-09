import type { CommandLine, OnBeforeRequestListenerDetails, WebContents, WebFrameMain } from 'electron';

/** Chromium resource-hint DNS bypasses webRequest and X-DNS-Prefetch-Control for explicit links.
 * Disable only this optimization before app readiness; normal HTTP/DNS resolution remains available.
 * Supported Blink setting: third_party/blink/renderer/core/frame/settings.json5 (dnsPrefetchingEnabled).
 */
export function configureVoiceSettingsConfinement(
  commandLine: Pick<CommandLine, 'getSwitchValue' | 'appendSwitch'>,
): void {
  const settings = commandLine
    .getSwitchValue('blink-settings')
    .split(',')
    .filter((setting) => setting && !/^dnsPrefetchingEnabled(?:=|$)/.test(setting));
  commandLine.appendSwitch('blink-settings', [...settings, 'dnsPrefetchingEnabled=false'].join(','));
}

/** Main-process lifetime guard. An opaque frame gets no configuration until confirm succeeds. */
export class VoiceSettingsGuard {
  private readonly windows = new Map<number, { contents: WebContents; frames: Set<number>; dialogs: Set<string> }>();

  constructor(private readonly backendUrl: () => string | undefined) {}

  attach(contents: WebContents): void {
    const state = { contents, frames: new Set<number>(), dialogs: new Set<string>() };
    this.windows.set(contents.id, state);
    const blocked = (frame: WebFrameMain | null | undefined) => {
      for (let current = frame; current; current = current.parent) {
        if (state.frames.has(current.frameTreeNodeId)) return true;
      }
      return false;
    };
    const navigation = (details: {
      frame: WebFrameMain | null;
      initiator?: WebFrameMain | null;
      preventDefault(): void;
    }) => {
      if (blocked(details.frame) || blocked(details.initiator) || (!details.frame && this.blocksPopups(contents))) {
        details.preventDefault();
      }
    };
    contents.on('will-frame-navigate', navigation);
    contents.on('will-redirect', navigation);
    contents.on('destroyed', () => this.windows.delete(contents.id));
  }

  confirm(contents: WebContents, sender: WebFrameMain | null, dialogId: unknown, resourceId: unknown): boolean {
    const state = this.windows.get(contents.id);
    const backend = this.backendUrl();
    if (
      !state ||
      !backend ||
      sender !== contents.mainFrame ||
      typeof dialogId !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(dialogId) ||
      typeof resourceId !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9._-]{0,255}$/.test(resourceId) ||
      state.dialogs.has(dialogId)
    )
      return false;
    const candidates = contents.mainFrame.framesInSubtree.filter(
      (frame) => frame.name === `voice-settings-${dialogId}`,
    );
    const frame = candidates[0];
    if (
      candidates.length !== 1 ||
      !frame ||
      frame.parent !== contents.mainFrame ||
      frame.origin !== 'null' ||
      frame.url !== `${backend}/api/voice-settings/${resourceId}/frame.html`
    )
      return false;
    state.frames.add(frame.frameTreeNodeId);
    state.dialogs.add(dialogId);
    return true;
  }

  blocksPopups(contents: WebContents): boolean {
    const state = this.windows.get(contents.id);
    return !!state && contents.mainFrame.framesInSubtree.some((frame) => state.frames.has(frame.frameTreeNodeId));
  }

  blocksRequest(details: OnBeforeRequestListenerDetails): boolean {
    const state = details.webContentsId === undefined ? undefined : this.windows.get(details.webContentsId);
    if (!state) return false;
    for (let frame = details.frame; frame; frame = frame.parent) {
      if (state.frames.has(frame.frameTreeNodeId)) return true;
    }
    // A vanished frame cannot acquire an unguarded request path during removal/navigation.
    return !details.frame && state.frames.size > 0;
  }
}
