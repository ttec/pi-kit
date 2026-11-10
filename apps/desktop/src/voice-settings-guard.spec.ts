import { describe, expect, it, vi } from 'vitest';
import type { WebContents, WebFrameMain } from 'electron';
import { VoiceSettingsGuard, configureVoiceSettingsConfinement } from './voice-settings-guard';

const dialogId = '6d36de21-24cb-4ac4-bc94-08f6a893a9bb';
const url = 'http://127.0.0.1:9911/api/voice-settings/test/frame.html';
function setup() {
  const main = { frameTreeNodeId: 1, url: 'app://pi-kit/', framesInSubtree: [] };
  const frame = { frameTreeNodeId: 2, name: '', url: `${url}#${dialogId}`, parent: main, origin: 'null' };
  main.framesInSubtree = [main, frame] as never;
  const listeners = new Map<string, (event: unknown) => void>();
  const contents = {
    id: 10,
    mainFrame: main,
    on: (event: string, handler: (event: unknown) => void) => listeners.set(event, handler),
  };
  const guard = new VoiceSettingsGuard(() => 'http://127.0.0.1:9911');
  guard.attach(contents as unknown as WebContents);
  return { main, frame, contents: contents as unknown as WebContents, listeners, guard };
}

describe('VoiceSettingsGuard', () => {
  it('disables speculative DNS while preserving unrelated Blink settings', () => {
    const appendSwitch = vi.fn();
    configureVoiceSettingsConfinement({
      getSwitchValue: () => 'preferredColorScheme=1,dnsPrefetchingEnabled=true',
      appendSwitch,
    });
    expect(appendSwitch).toHaveBeenCalledWith('blink-settings', 'preferredColorScheme=1,dnsPrefetchingEnabled=false');
  });
  it('confirms only one opaque direct child with the exact dialog and registered resource path', () => {
    const s = setup();
    expect(s.guard.confirm(s.contents, s.main as unknown as WebFrameMain, dialogId, 'test')).toBe(true);
    expect(s.guard.confirm(s.contents, s.frame as unknown as WebFrameMain, dialogId, 'test')).toBe(false);
    expect(s.guard.confirm(s.contents, s.main as unknown as WebFrameMain, dialogId, 'test')).toBe(false);
    expect(s.guard.blocksPopups(s.contents)).toBe(true);
  });

  it('rejects duplicate URLs and same-origin or substituted bootstrap documents', () => {
    for (const change of ['duplicate', 'origin', 'query', 'missing-fragment', 'wrong-fragment', 'parent']) {
      const s = setup();
      if (change === 'duplicate') s.main.framesInSubtree.push({ ...s.frame, frameTreeNodeId: 3 } as never);
      if (change === 'origin') s.frame.origin = 'http://127.0.0.1:9911';
      if (change === 'query') s.frame.url = `${url}?substitution=yes#${dialogId}`;
      if (change === 'missing-fragment') s.frame.url = url;
      if (change === 'wrong-fragment') s.frame.url = `${url}#${crypto.randomUUID()}`;
      if (change === 'parent') s.frame.parent = {} as never;
      expect(s.guard.confirm(s.contents, s.main as unknown as WebFrameMain, dialogId, 'test')).toBe(false);
    }
  });

  it('blocks resources, redirects and self-navigation even after the frame URL changes', () => {
    const s = setup();
    s.guard.confirm(s.contents, s.main as unknown as WebFrameMain, dialogId, 'test');
    s.frame.url = 'about:blank';
    for (const resourceType of ['image', 'xhr', 'ping', 'subFrame', 'script', 'webSocket']) {
      expect(
        s.guard.blocksRequest({
          webContentsId: 10,
          frame: s.frame,
          url: 'https://outside.test/key',
          resourceType,
        } as never),
      ).toBe(true);
    }
    for (const event of ['will-frame-navigate', 'will-redirect']) {
      const preventDefault = vi.fn();
      s.listeners.get(event)?.({ frame: s.frame, initiator: s.frame, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    }
    expect(s.guard.blocksRequest({ webContentsId: 10, frame: null } as never)).toBe(true);
  });

  it('restores popup behavior after removal while never reusing approval for a replacement', () => {
    const s = setup();
    s.guard.confirm(s.contents, s.main as unknown as WebFrameMain, dialogId, 'test');
    s.main.framesInSubtree = [s.main] as never;
    expect(s.guard.blocksPopups(s.contents)).toBe(false);
    s.main.framesInSubtree.push({ ...s.frame, frameTreeNodeId: 3 } as never);
    expect(s.guard.confirm(s.contents, s.main as unknown as WebFrameMain, dialogId, 'test')).toBe(false);
  });
});
