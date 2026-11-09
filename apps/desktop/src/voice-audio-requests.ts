import type { OnBeforeSendHeadersListenerDetails } from 'electron';
import { VOICE_AUDIO_API_PATH, VOICE_AUDIO_STREAM_PATH } from '@pi-kit/protocol';

export function voiceAudioWebSocketUrl(backendUrl: string): string {
  return `${backendUrl.replace(/^http:/, 'ws:')}${VOICE_AUDIO_STREAM_PATH}`;
}

export function mayAuthorizeAppRequest(
  details: OnBeforeSendHeadersListenerDetails,
  backendUrl: string,
  rendererOrigin: string,
): boolean {
  const origin = details.requestHeaders['Origin'] ?? details.requestHeaders['origin'];
  if (origin !== rendererOrigin) return false;
  const websocket = details.resourceType === 'webSocket' || /^wss?:/.test(details.url);
  if (!websocket && !details.url.startsWith(`${backendUrl}/`)) return false;
  const audioHttp = details.url.startsWith(`${backendUrl}${VOICE_AUDIO_API_PATH}/`);
  if (!websocket && !audioHttp) return true;
  const frame = details.frame;
  if (!frame || frame.parent !== null || frame.origin !== rendererOrigin || frame !== details.webContents?.mainFrame)
    return false;
  if (websocket) {
    return (
      details.resourceType === 'webSocket' &&
      details.method === 'GET' &&
      details.url === voiceAudioWebSocketUrl(backendUrl)
    );
  }
  return (
    details.method === 'POST' &&
    ['pair', 'grant', 'interrupt'].some((route) => details.url === `${backendUrl}${VOICE_AUDIO_API_PATH}/${route}`)
  );
}
