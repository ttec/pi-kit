import { computed } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { bootstrapApplication } from '@angular/platform-browser';
import {
  configureWorkbench,
  createBackendConnection,
  readWorkbenchFragment,
  scopedBackendConnection,
  WorkbenchSelectionSchema,
  type BackendConnection,
  type WorkbenchSelection,
} from '@pi-kit/api';
import { prepareUiStorage, readStorage, writeStorage } from '@pi-kit/data-access';
import { EnvironmentSchema, NativeWorkbenchBootstrapSchema, type NativeWorkbenchBootstrap } from '@pi-kit/protocol';
import { ThreadsStore, TrustStore } from '@pi-kit/threads/api';
import { filter, firstValueFrom, timeout } from 'rxjs';
import { App } from './app/app';
import { buildAppConfig } from './app/app.config';

// CopilotKit takes its runtime URL and headers at provide time, and both come from the preload
// (Electron) or the dev token endpoint (browser), so resolve them before bootstrapping. If the
// backend is unreachable the app still starts; the health indicator shows the failure.
function currentSelection(): WorkbenchSelection | undefined {
  try {
    const parsed = WorkbenchSelectionSchema.safeParse(
      JSON.parse(readStorage('pi-kit.workbench-ref.v1', 'controller') ?? 'null'),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
async function start(): Promise<void> {
  const entry = createBackendConnection();
  const [entryUrl, token, native] = await Promise.all([
    entry.url(),
    entry.token().catch(() => ''),
    window.piKit?.getWorkbenchBootstrap?.(),
    prepareUiStorage(),
  ]);
  if (native !== undefined) {
    await startNativeWorkbench(entry, entryUrl, NativeWorkbenchBootstrapSchema.parse(native));
    return;
  }
  const selection = readWorkbenchFragment(location.hash) ?? currentSelection();
  let entryId = readStorage('pi-kit.entryInstance', 'controller') ?? undefined;
  try {
    const response = await fetch(entryUrl + '/api/instance', {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(entry.mode === 'phone' ? { credentials: 'same-origin' } : {}),
      redirect: 'error',
    });
    if (response.ok) {
      entryId = EnvironmentSchema.parse(await response.json()).instanceId;
      writeStorage('pi-kit.entryInstance', entryId, 'controller');
    }
  } catch {
    /* The last known entry identity decides until the backend answers again. */
  }
  const remoteOwner = selection && selection.instanceId !== entryId ? selection.instanceId : undefined;
  configureWorkbench({ entryId, ownerId: selection?.instanceId ?? entryId, remote: !!remoteOwner, selection });
  window.addEventListener('hashchange', () => {
    const next = readWorkbenchFragment(location.hash),
      current = currentSelection() ?? selection;
    if (
      next &&
      (!current ||
        next.instanceId !== current.instanceId ||
        next.cwd !== current.cwd ||
        next.threadId !== current.threadId)
    )
      location.reload();
  });
  if (remoteOwner) await prepareUiStorage(remoteOwner);
  const backend = remoteOwner ? scopedBackendConnection(entry, remoteOwner) : entry;
  const url = await backend.url();
  await bootstrapApplication(App, buildAppConfig({ url, token }, backend, undefined, entry));
}

async function verifyNativeIdentity(url: string, expected: string): Promise<void> {
  const response = await fetch(url + '/api/instance', {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok || EnvironmentSchema.parse(await response.json()).instanceId !== expected)
    throw new Error('The workbench backend identity did not match.');
}

async function startNativeWorkbench(entry: BackendConnection, entryUrl: string, native: NativeWorkbenchBootstrap) {
  const bridge = window.piKit;
  if (!bridge?.confirmWorkbenchReady) throw new Error('The desktop workbench bridge is unavailable.');
  const { entryId, instanceId, threadId } = native;
  const remote = instanceId !== entryId;
  const backend = remote ? scopedBackendConnection(entry, instanceId) : entry;
  const url = await backend.url();
  await Promise.all([
    verifyNativeIdentity(entryUrl, entryId),
    remote && verifyNativeIdentity(url, instanceId),
    remote && prepareUiStorage(instanceId),
  ]);
  configureWorkbench({ entryId, ownerId: instanceId, remote, fixedOwner: true, selection: { instanceId, threadId } });
  const app = await bootstrapApplication(App, buildAppConfig({ url, token: '' }, backend, undefined, entry));
  const threads = app.injector.get(ThreadsStore);
  const trust = app.injector.get(TrustStore);
  const ready = computed(() => {
    const target = threads.threads().find((thread) => thread.id === threadId && thread.instanceId === instanceId);
    const prompt = trust.prompt();
    // A first trust decision needs a visible window. The existing selection will continue once the user answers.
    return (
      !!target && (threads.selectedId() === threadId || (prompt?.mode === 'first' && prompt.state.cwd === target.cwd))
    );
  });
  await firstValueFrom(toObservable(ready, { injector: app.injector }).pipe(filter(Boolean), timeout(10_000)));
  await bridge.confirmWorkbenchReady(native);
}

start().catch((err) => console.error(err));
