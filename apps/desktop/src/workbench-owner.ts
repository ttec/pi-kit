import {
  EnvironmentSchema,
  PeerManagerSchema,
  ThreadSummarySchema,
  type NativeWorkbenchBootstrap,
  type OpenWorkbenchRequest,
} from '@pi-kit/protocol';
import type { BackendEndpoint } from '@pi-kit/service-host';
import { z } from 'zod';

const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const ThreadDirectorySchema = z.array(ThreadSummarySchema.pick({ id: true, instanceId: true, archived: true }));

interface WorkbenchOwner {
  readonly entryId: string;
  readonly pairId?: string;
  readonly fingerprint?: string;
}

export class WorkbenchOwnerAuthority {
  constructor(private readonly endpoint: BackendEndpoint) {}

  /** Read only through the host's backend. A renderer never supplies a network address or receives this token. */
  private async read(path: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(this.endpoint.url + path, {
      headers: { authorization: `Bearer ${this.endpoint.token}` },
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
    if (!response.body) throw new Error('The workbench reply is empty.');
    const reader = response.body.getReader();
    try {
      if (!response.ok) throw new Error('The workbench request was denied.');
      const chunks: Buffer[] = [];
      let bytes = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_REPLY_BYTES) throw new Error('The workbench reply is too large.');
        chunks.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }

  private async owner(ref: OpenWorkbenchRequest, signal: AbortSignal): Promise<WorkbenchOwner> {
    const directory = PeerManagerSchema.parse(await this.read('/api/instances', signal));
    const entryId = directory.self.instanceId;
    if (entryId === ref.instanceId) return { entryId };
    const peer = directory.peers.find(
      (candidate) => candidate.peerId === ref.instanceId && candidate.state === 'active' && !candidate.unpairPending,
    );
    if (!peer) throw new Error('The workbench owner is unavailable.');
    return { entryId, pairId: peer.pairId, fingerprint: peer.fingerprint };
  }

  async verify(
    ref: OpenWorkbenchRequest,
    signal: AbortSignal,
    previous?: WorkbenchOwner,
  ): Promise<{ owner: WorkbenchOwner; bootstrap: NativeWorkbenchBootstrap }> {
    const owner = await this.owner(ref, signal);
    if (previous) this.assertSameOwner(previous, owner);
    const prefix = `/api/instances/${ref.instanceId}/proxy`;
    const identity = EnvironmentSchema.parse(await this.read(prefix + '/api/instance', signal));
    if (identity.instanceId !== ref.instanceId) throw new Error('The workbench owner did not match.');
    // Use the same active-thread list as workbench startup. The individual "open" endpoint changes last-opened state.
    const threads = ThreadDirectorySchema.parse(await this.read(prefix + '/api/threads', signal));
    if (
      !threads.some((thread) => thread.id === ref.threadId && thread.instanceId === ref.instanceId && !thread.archived)
    )
      throw new Error('The work chat is unavailable.');
    this.assertSameOwner(owner, await this.owner(ref, signal));
    return { owner, bootstrap: { ...ref, entryId: owner.entryId } };
  }

  private assertSameOwner(expected: WorkbenchOwner, actual: WorkbenchOwner): void {
    if (
      expected.entryId !== actual.entryId ||
      expected.pairId !== actual.pairId ||
      expected.fingerprint !== actual.fingerprint
    )
      throw new Error('The workbench authority changed.');
  }
}
