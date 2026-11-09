import { VoiceSettingsFrameMessageSchema, type VoiceSettingsHostMessage } from '@pi-kit/protocol';

/** The bootstrap is source-bound; thereafter only the transferred port can reach the active dialog. */
export function connectVoiceSettingsChannel(options: {
  frame: HTMLIFrameElement;
  dialogId: string;
  confirm: () => Promise<boolean>;
  receive: (message: unknown) => Promise<void>;
  failed: () => void;
  dismiss: () => void;
}) {
  const { frame, dialogId } = options;
  let port: MessagePort | undefined;
  let closed = false;
  let connecting = false;
  let loads = 0;
  const close = () => {
    closed = true;
    clearTimeout(timeout);
    window.removeEventListener('message', ready);
    window.removeEventListener('message', dismiss);
    frame.removeEventListener('load', loaded);
    if (port) {
      port.onmessage = null;
      port.close();
      port = undefined;
    }
  };
  const fail = () => {
    if (!closed) {
      close();
      options.failed();
    }
  };
  const loaded = () => {
    if (++loads > 1) fail();
  };
  const dismiss = (event: MessageEvent) => {
    if (closed || !port || event.source !== frame.contentWindow || event.origin !== 'null') return;
    const data: unknown = event.data;
    if (
      data &&
      typeof data === 'object' &&
      Object.keys(data).length === 2 &&
      'type' in data &&
      data.type === 'pi-kit:voice-settings-dismiss' &&
      'dialogId' in data &&
      data.dialogId === dialogId
    )
      options.dismiss();
  };
  const ready = async (event: MessageEvent) => {
    if (closed || connecting || event.source !== frame.contentWindow || event.origin !== 'null') return;
    const parsed = VoiceSettingsFrameMessageSchema.safeParse(event.data);
    if (!parsed.success || parsed.data.type !== 'ready' || parsed.data.dialogId !== dialogId) return;
    connecting = true;
    try {
      if (!(await options.confirm())) {
        fail();
        return;
      }
      if (closed) return;
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = (message) => {
        if (!closed) {
          const parsed = VoiceSettingsFrameMessageSchema.safeParse(message.data);
          if (
            parsed.success &&
            parsed.data.dialogId === dialogId &&
            parsed.data.type === 'ready' &&
            parsed.data.payload.supportedVersions.includes(1)
          )
            clearTimeout(timeout);
          void options.receive(message.data);
        }
      };
      port.start();
      frame.contentWindow?.postMessage({ type: 'pi-kit:voice-settings-port', dialogId }, '*', [channel.port2]);
      window.removeEventListener('message', ready);
    } catch {
      fail();
    }
  };
  const timeout = setTimeout(fail, 15_000);
  window.addEventListener('message', ready);
  window.addEventListener('message', dismiss);
  frame.addEventListener('load', loaded);
  return {
    close,
    post: (message: VoiceSettingsHostMessage) => {
      if (!closed) port?.postMessage(message);
    },
  };
}
