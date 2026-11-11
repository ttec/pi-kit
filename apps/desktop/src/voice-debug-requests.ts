import { createHmac } from 'node:crypto';
import type { OnBeforeSendHeadersListenerDetails } from 'electron';
import { VOICE_DEBUG_FLAG, VOICE_DEBUG_HEADER, VOICE_DEBUG_ROUTES, voiceDebugGrantPayload } from '@pi-kit/protocol';

export function voiceDebugAtStartup(args: readonly string[]): boolean {
  return args.includes(VOICE_DEBUG_FLAG);
}

/** This marker is minted by the ordinary desktop document's trusted request hook. */
export function markVoiceDebugRequest(
  details: OnBeforeSendHeadersListenerDetails,
  backendUrl: string,
  rendererOrigin: string,
  ownerWebContentsId: number | undefined,
  ownerToken: string,
  runId: string | undefined,
  now = Date.now(),
): void {
  const headers = details.requestHeaders;
  for (const key of Object.keys(headers)) if (key.toLowerCase() === VOICE_DEBUG_HEADER) delete headers[key];
  if (!runId || ownerWebContentsId === undefined || details.webContents?.id !== ownerWebContentsId) return;
  const frame = details.frame;
  const origin = headers['Origin'] ?? headers['origin'];
  if (!frame || frame.parent !== null || frame !== details.webContents.mainFrame || origin !== rendererOrigin) return;
  if (details.method !== 'POST') return;
  const route = Object.values(VOICE_DEBUG_ROUTES).find((path) => details.url === backendUrl + path);
  if (!route) return;
  const time = String(now);
  const signature = createHmac('sha256', ownerToken)
    .update(voiceDebugGrantPayload(runId, time, route))
    .digest('base64url');
  headers[VOICE_DEBUG_HEADER] = `v1.${runId}.${time}.${signature}`;
}
