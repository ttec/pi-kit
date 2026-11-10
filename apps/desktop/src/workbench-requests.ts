/** Native HTTP authority for one trusted workbench document. */
export type WorkbenchRequestScope = 'ordinary' | { readonly remoteOwner?: string };

const nativeBrowserPath = /\/api\/(?:browser|(?:instances\/[^/]+\/)?threads\/[^/]+\/browser)(?:[/;]|$)/i;
const instanceProxyPath = /^\/api\/instances\/[^/]+\/proxy(?:\/|$)/i;
const entryReadMethods = new Set(['GET', 'HEAD']);

/** The peer proxy still authenticates the peer and applies its reviewed route allowlist. */
export function mayRequestWorkbenchBackend(
  url: string,
  method: string,
  backendUrl: string,
  scope: WorkbenchRequestScope | undefined,
): boolean {
  if (scope === 'ordinary') return true;
  const target = new URL(url);
  const backend = new URL(backendUrl);
  const websocket = target.protocol === 'ws:' || target.protocol === 'wss:';
  const targetOrigin = websocket ? target.origin.replace(/^ws/, 'http') : target.origin;
  if (targetOrigin !== backend.origin) return true;
  if (websocket) return false;

  const path = target.pathname;
  let decoded: string;
  try {
    // Express may match case-insensitively and decode parameter segments. Reject native
    // browser routes even when the renderer deliberately uses an alternative spelling.
    decoded = path
      .split('/')
      .map((segment) => decodeURIComponent(segment).replaceAll('/', '%2F'))
      .join('/');
  } catch {
    return false;
  }
  if (nativeBrowserPath.test(path) || nativeBrowserPath.test(decoded)) return false;
  // A preflight may lack a frame and cannot execute an application route.
  if (method === 'OPTIONS') return true;

  if (typeof scope === 'object' && scope.remoteOwner) {
    const ownerPrefix = `/api/instances/${scope.remoteOwner}/proxy/api/`;
    if (path.startsWith(ownerPrefix)) return true;
  }
  // A local run can drive a browser through its agent tools without using the browser API.
  // Fail closed if Electron no longer identifies the owning main frame.
  return entryReadMethods.has(method) && !instanceProxyPath.test(path) && !instanceProxyPath.test(decoded);
}
