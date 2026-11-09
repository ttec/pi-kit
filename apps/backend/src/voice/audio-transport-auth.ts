import { UnauthorizedException } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { DEVICE_CONTEXT_HEADER } from '@pi-kit/protocol';
import type { BackendConfig } from '../app/config';

/** Check the physical desktop listener and renderer before accepting transport authority. */
export function requireDesktopEndpoint(request: IncomingMessage, config: BackendConfig, path: string): string {
  const { socket, headers, headersDistinct } = request;
  const origin = headers.origin;
  if (
    config.host !== '127.0.0.1' ||
    socket.localAddress !== config.host ||
    socket.localPort !== config.port ||
    socket.remoteAddress !== '127.0.0.1' ||
    headers.host !== `${config.host}:${config.port}` ||
    headersDistinct.host?.length !== 1 ||
    headersDistinct.authorization?.length !== 1 ||
    headersDistinct.origin?.length !== 1 ||
    config.origins.length !== 1 ||
    !origin ||
    origin !== config.origins[0] ||
    !isRendererOrigin(origin) ||
    request.url !== path ||
    Object.keys(headers).some(isForwardedHeader)
  ) {
    throw new UnauthorizedException('Local desktop control is required.');
  }
  return origin;
}

function isRendererOrigin(origin: string): boolean {
  if (origin === 'app://pi-kit') return true;
  const url = URL.parse(origin);
  return !!url && (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === origin;
}

function isForwardedHeader(name: string): boolean {
  return (
    name === 'forwarded' ||
    name.startsWith('x-forwarded-') ||
    name === DEVICE_CONTEXT_HEADER ||
    name === 'x-pi-device-id' ||
    name === 'x-pi-peer-session' ||
    name === 'x-pi-peer-context'
  );
}
