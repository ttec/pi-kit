import { connectVoiceSettingsChannel } from './voice-settings-channel';

describe('voice settings channel', () => {
  it('rejects sibling sources, binds a port after confirmation, and closes it on a second load', async () => {
    const ports: {
      onmessage: ((event: MessageEvent) => void) | null;
      start: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      postMessage: ReturnType<typeof vi.fn>;
    }[] = [];
    vi.stubGlobal(
      'MessageChannel',
      class {
        port1 = { onmessage: null, start: vi.fn(), close: vi.fn(), postMessage: vi.fn() };
        port2 = {};
        constructor() {
          ports.push(this.port1);
        }
      },
    );
    const frame = document.createElement('iframe');
    const sibling = document.createElement('iframe');
    document.body.append(frame, sibling);
    const dialogId = crypto.randomUUID();
    const receive = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => true);
    const failed = vi.fn();
    const dismiss = vi.fn();
    const channel = connectVoiceSettingsChannel({ frame, dialogId, receive, confirm, failed, dismiss });
    const ready = {
      v: 1,
      dialogId,
      messageId: crypto.randomUUID(),
      type: 'ready',
      payload: { supportedVersions: [1] },
    };
    const message = (source: Window | null, data: unknown) =>
      window.dispatchEvent(new MessageEvent('message', { source, origin: 'null', data }));
    message(sibling.contentWindow, ready);
    message(frame.contentWindow, { ...ready, dialogId: crypto.randomUUID() });
    expect(confirm).not.toHaveBeenCalled();
    message(frame.contentWindow, ready);
    await Promise.resolve();
    expect(confirm).toHaveBeenCalledOnce();
    const staleHandler = ports[0].onmessage!;
    staleHandler({ data: ready } as MessageEvent);
    expect(receive).toHaveBeenCalledOnce();
    message(sibling.contentWindow, { type: 'pi-kit:voice-settings-dismiss', dialogId });
    message(frame.contentWindow, { type: 'pi-kit:voice-settings-dismiss', dialogId, arbitrary: true });
    expect(dismiss).not.toHaveBeenCalled();
    message(frame.contentWindow, { type: 'pi-kit:voice-settings-dismiss', dialogId });
    expect(dismiss).toHaveBeenCalledOnce();
    frame.dispatchEvent(new Event('load'));
    frame.dispatchEvent(new Event('load'));
    expect(failed).toHaveBeenCalledOnce();
    expect(ports[0].close).toHaveBeenCalledOnce();
    staleHandler({ data: ready } as MessageEvent);
    expect(receive).toHaveBeenCalledOnce();
    channel.close();
    frame.remove();
    sibling.remove();
    vi.unstubAllGlobals();
  });
});
