import {
  VoiceSettingsFrameMessageSchema,
  VoiceSettingsHostMessageSchema,
  type VoiceSettingsFrameMessage,
  type VoiceSettingsHostMessage,
} from '@pi-kit/protocol';

export interface VoiceSettingsEditorRuntime {
  /** The bundled editor must clear password inputs immediately after sending a candidate. */
  send(
    message: {
      [T in VoiceSettingsFrameMessage['type']]: {
        type: T;
        payload: Extract<VoiceSettingsFrameMessage, { type: T }>['payload'];
      };
    }[VoiceSettingsFrameMessage['type']],
  ): void;
  onMessage(listener: (message: VoiceSettingsHostMessage) => void): void;
}

declare global {
  interface Window {
    voiceSettingsEditor?: VoiceSettingsEditorRuntime;
  }
}

/** Bundled together with the shared parsers. Neither the editor nor the bootstrap receives a network capability. */
export function installVoiceSettingsRuntime(target: Window): void {
  if (target.parent === target) return;
  // Peer-connection sockets do not use Electron's HTTP request interception. Remove these
  // frame-local entry points before any registered editor executes; CSP prevents fresh script realms.
  for (const name of [
    'RTCPeerConnection',
    'webkitRTCPeerConnection',
    'mozRTCPeerConnection',
    'RTCIceTransport',
    'RTCDtlsTransport',
    'RTCSctpTransport',
  ]) {
    Object.defineProperty(target, name, { value: undefined, writable: false, configurable: false });
  }
  // An opaque sandbox may clear window.name during navigation. The fragment stays local to this document.
  const dialogId = target.location.hash.slice(1);
  let port: MessagePort | undefined;
  let listener: ((message: VoiceSettingsHostMessage) => void) | undefined;
  let initialized = false;
  let collecting = false;
  const seen = new Set<string>();
  const ready = VoiceSettingsFrameMessageSchema.safeParse({
    v: 1,
    dialogId,
    messageId: crypto.randomUUID(),
    type: 'ready',
    payload: { supportedVersions: [1] },
  });
  if (!ready.success) return;
  const dispose = () => {
    port?.close();
    port = undefined;
    listener = undefined;
    initialized = false;
  };
  const runtime: VoiceSettingsEditorRuntime = {
    onMessage(callback) {
      listener = callback;
    },
    send(message) {
      if (!port || !initialized || message.type === 'ready' || (message.type === 'candidate' && !collecting)) return;
      const parsed = VoiceSettingsFrameMessageSchema.safeParse({
        ...message,
        v: 1,
        dialogId,
        messageId: crypto.randomUUID(),
      });
      if (!parsed.success) return;
      if (message.type === 'candidate') collecting = false;
      port.postMessage(parsed.data);
    },
  };
  Object.defineProperty(target, 'voiceSettingsEditor', { value: runtime, writable: false });
  const connect = (event: MessageEvent) => {
    if (
      event.source !== target.parent ||
      port ||
      event.data?.type !== 'pi-kit:voice-settings-port' ||
      event.data.dialogId !== dialogId ||
      event.ports.length !== 1
    )
      return;
    port = event.ports[0];
    target.removeEventListener('message', connect);
    port.onmessage = (event) => {
      const parsed = VoiceSettingsHostMessageSchema.safeParse(event.data);
      if (!parsed.success || parsed.data.dialogId !== dialogId || seen.has(parsed.data.messageId)) return;
      if (seen.size >= 4096) {
        dispose();
        return;
      }
      seen.add(parsed.data.messageId);
      const message = parsed.data;
      if (message.type === 'init') {
        if (initialized) return;
        initialized = true;
        target.document.documentElement.lang = message.payload.uiLanguage;
      } else if (!initialized) return;
      if (message.type === 'collect') collecting = true;
      listener?.(message);
    };
    port.start();
    port.postMessage(ready.data);
  };
  target.addEventListener('message', connect);
  target.addEventListener('keydown', (event) => {
    if (initialized && event.key === 'Escape') {
      event.preventDefault();
      target.parent.postMessage({ type: 'pi-kit:voice-settings-dismiss', dialogId }, '*');
    }
  });
  target.addEventListener('pagehide', dispose, { once: true });
  target.parent.postMessage(ready.data, '*');
}

if (typeof window !== 'undefined') installVoiceSettingsRuntime(window);
