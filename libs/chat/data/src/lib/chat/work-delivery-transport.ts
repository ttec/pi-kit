import type { BackendService } from '@pi-kit/api';
import {
  DeliveryResultSchema,
  GetDeliveryStatusResultSchema,
  VOICE_CONTRACT_HASHES,
  WorkDeliveryEnvironmentSchema,
  WorkDeliveryConfirmationSchema,
  WorkDeliveryRunSchema,
  WorkDeliveryRetrySchema,
  type DeliveryResult,
  type WorkDeliveryCapability,
  type WorkDeliveryRun,
} from '@pi-kit/protocol';

const contract = VOICE_CONTRACT_HASHES.find((entry) => entry.name === 'C-D')!;
const jsonHeaders = { 'Content-Type': 'application/json' };
const readTimeout = () => AbortSignal.timeout(10_000);
type DeliveryIdentity = Pick<DeliveryResult, 'requestId' | 'threadRef'>;
export type ConfirmableDelivery = Extract<DeliveryResult, { status: 'failed' }>;

function sameDelivery(left: DeliveryIdentity, right: DeliveryIdentity): boolean {
  return (
    left.requestId === right.requestId &&
    left.threadRef.instanceId === right.threadRef.instanceId &&
    left.threadRef.threadId === right.threadRef.threadId
  );
}

export async function readWorkDeliveryCapability(
  backend: Pick<BackendService, 'fetch'>,
  ownerId: string | undefined,
  signal: AbortSignal = readTimeout(),
): Promise<WorkDeliveryCapability | 'legacy' | undefined> {
  if (!ownerId) return undefined;
  try {
    const response = await backend.fetch('/api/instance', { cache: 'no-store', signal, redirect: 'error' });
    if (!response.ok || response.redirected) return undefined;
    const { instanceId, workDelivery } = WorkDeliveryEnvironmentSchema.parse(await response.json());
    if (instanceId !== ownerId) return undefined;
    if (
      workDelivery?.state === 'ready' &&
      (workDelivery.version !== contract.version || workDelivery.sha256 !== contract.sha256)
    )
      return undefined;
    return workDelivery ?? 'legacy';
  } catch {
    return undefined;
  }
}

export async function composerDeliveryMode(
  backend: Pick<BackendService, 'fetch'>,
  ownerId: string | undefined,
  peer: boolean,
): Promise<'legacy' | 'tracked' | 'unavailable'> {
  const capability = await readWorkDeliveryCapability(backend, ownerId);
  if (capability === 'legacy' || capability?.state === 'unsupported') return 'legacy';
  return capability?.state === 'ready' &&
    capability.operations.includes('run') &&
    capability.operations.includes('status') &&
    (!peer || capability.operations.includes('peer'))
    ? 'tracked'
    : 'unavailable';
}

/** Pins a single intentional send and leaves only a read operation after its POST. */
export class ComposerDeliveryAttempt {
  private posted = false;
  private readonly body: WorkDeliveryRun;

  constructor(
    private readonly backend: Pick<BackendService, 'fetch'>,
    body: WorkDeliveryRun,
  ) {
    this.body = WorkDeliveryRunSchema.parse(body);
  }

  async post(signal?: AbortSignal | null, a2uiCatalogAvailable?: boolean): Promise<Response> {
    if (this.posted) throw new Error('Work delivery has already been attempted.');
    signal?.throwIfAborted();
    const body = JSON.stringify({
      ...this.body,
      ...(a2uiCatalogAvailable === undefined ? {} : { presentation: { a2uiCatalogAvailable } }),
    });
    this.posted = true;
    return this.backend.fetch('/api/work-delivery/run', {
      method: 'POST',
      redirect: 'error',
      headers: { ...jsonHeaders, Accept: 'text/event-stream' },
      body,
      signal,
    });
  }

  async observe(): Promise<'unattempted' | DeliveryResult | undefined> {
    if (!this.posted) return 'unattempted';
    const { requestId, threadRef } = this.body.intake;
    return observeComposerDelivery(this.backend, { requestId, threadRef });
  }
}

async function deliveryControl(
  backend: Pick<BackendService, 'fetch'>,
  action: 'status' | 'confirmation' | 'retry',
  body: unknown,
): Promise<unknown> {
  const response = await backend.fetch(`/api/work-delivery/${action}`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(body),
    cache: 'no-store',
    redirect: 'error',
    signal: readTimeout(),
  });
  if (!response.ok || response.redirected) throw new Error('Work delivery could not be verified.');
  return response.json();
}

async function observeComposerDelivery(
  backend: Pick<BackendService, 'fetch'>,
  identity: DeliveryIdentity,
): Promise<DeliveryResult | undefined> {
  try {
    const result = GetDeliveryStatusResultSchema.parse(await deliveryControl(backend, 'status', identity));
    if (result.found && sameDelivery(identity, result.delivery)) return result.delivery;
  } catch {
    // Continuity could not be established. A status failure cannot authorize another POST.
  }
  return undefined;
}

export async function retryComposerDelivery(
  backend: Pick<BackendService, 'fetch'>,
  failed: ConfirmableDelivery,
  peer: boolean,
  current: () => boolean,
): Promise<DeliveryResult | undefined> {
  if (failed.retry !== 'sameIdAfterConfirmation') return undefined;
  const { requestId, threadRef, deliveryRevision } = failed;
  const identity = { requestId, threadRef };
  const capability = await readWorkDeliveryCapability(backend, threadRef.instanceId);
  if (
    !current() ||
    capability === 'legacy' ||
    capability?.state !== 'ready' ||
    !capability.operations.includes('status') ||
    !capability.operations.includes('confirmation') ||
    (peer && !capability.operations.includes('peer'))
  )
    return undefined;
  try {
    const confirmation = WorkDeliveryConfirmationSchema.parse(
      await deliveryControl(backend, 'confirmation', {
        ...identity,
        expectedDeliveryRevision: deliveryRevision,
      }),
    );
    if (
      !current() ||
      !sameDelivery(confirmation, identity) ||
      confirmation.expectedDeliveryRevision !== deliveryRevision ||
      Date.parse(confirmation.expiresAt) <= Date.now()
    )
      return undefined;
    const body = WorkDeliveryRetrySchema.parse({
      ...identity,
      expectedDeliveryRevision: deliveryRevision,
      confirmationId: confirmation.confirmationId,
      previousAttemptId: confirmation.previousAttemptId,
    });
    const result = DeliveryResultSchema.parse(await deliveryControl(backend, 'retry', body));
    if (sameDelivery(identity, result) && result.deliveryRevision > deliveryRevision) return result;
  } catch {
    // After any ambiguity, only inspect the original request. The confirmation is never replayed.
  }
  const observed = await observeComposerDelivery(backend, identity);
  return observed && observed.deliveryRevision > deliveryRevision ? observed : undefined;
}
