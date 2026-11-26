import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { WorkIntakeEnvelope } from '@pi-kit/protocol';
import { WorkDeliveriesRepository, type WorkReceiverAuthority } from '../db/work-deliveries.repository';
import { WorkDeliveryRejected, type ReceiverScope, type WorkGuard } from '../db/work-deliveries.schema';

export interface WorkRuntimeRun {
  intake: WorkIntakeEnvelope;
  source: 'voice' | 'workbench';
  signal: AbortSignal;
  assertTarget?(): void;
  accepted(status: 'queued' | 'submitted'): void;
}
export abstract class WorkDeliveryRuntime {
  abstract run(request: WorkRuntimeRun): Promise<void>;
}

/** First admissions dispatch once in this process. Repeats and reconnects only observe. */
@Injectable()
export class WorkDeliveryService implements OnModuleDestroy {
  private readonly shutdown = new AbortController();
  private readonly pending = new Map<string, Promise<void>>();
  constructor(
    private readonly repository: WorkDeliveriesRepository,
    private readonly runtime: WorkDeliveryRuntime,
  ) {}
  async receiveAndQueue(input: WorkIntakeEnvelope, authority: WorkReceiverAuthority) {
    this.shutdown.signal.throwIfAborted();
    const admitted = await this.repository.receiveAndQueue(input, authority);
    return admitted;
  }
  dispatchAccepted(input: WorkIntakeEnvelope): Promise<void> {
    const current = this.pending.get(input.requestId);
    if (current) return current;
    const handoff = this.repository
      .admittedRequest(input.requestId)
      .then((request) => this.dispatch(request.intake, request.source));
    this.pending.set(input.requestId, handoff);
    void handoff.finally(() => this.pending.delete(input.requestId)).catch(() => undefined);
    return handoff;
  }
  prepareSenderOnce(...args: Parameters<WorkDeliveriesRepository['prepareSenderOnce']>) {
    return this.repository.prepareSenderOnce(...args);
  }
  readOriginalSender(...args: Parameters<WorkDeliveriesRepository['readOriginalSender']>) {
    return this.repository.readOriginalSender(...args);
  }
  readVoiceSender(...args: Parameters<WorkDeliveriesRepository['readVoiceSender']>) {
    return this.repository.readVoiceSender(...args);
  }
  statusForCaller(...args: Parameters<WorkDeliveriesRepository['statusForCaller']>) {
    return this.repository.statusForCaller(...args);
  }
  senderStatus(...args: Parameters<WorkDeliveriesRepository['senderStatus']>) {
    return this.repository.senderStatus(...args);
  }
  observeSender(...args: Parameters<WorkDeliveriesRepository['observeSender']>) {
    return this.repository.observeSender(...args);
  }
  recover() {
    return this.repository.recover();
  }
  /** Called only by a direct user resend action; preserve the retained original bytes and destination. */
  async resend(scope: ReceiverScope, guard: WorkGuard<ReceiverScope>) {
    const known = await this.repository.statusForCaller(scope, guard);
    if (!known.found) throw new WorkDeliveryRejected('NOT_FOUND');
    if (this.pending.has(scope.requestId)) return known.delivery;
    const original = await this.repository.originalIntake(scope, guard);
    if (!original) throw new WorkDeliveryRejected('NOT_FOUND');
    await this.dispatchAccepted(original.intake);
    const result = await this.repository.statusForCaller(scope, guard);
    if (!result.found) throw new WorkDeliveryRejected('NOT_FOUND');
    return result.delivery;
  }
  private async dispatch(intake: WorkIntakeEnvelope, source: 'voice' | 'workbench'): Promise<void> {
    let accepted = false;
    let observation = Promise.resolve();
    try {
      this.shutdown.signal.throwIfAborted();
      await this.runtime.run({
        intake,
        source,
        signal: this.shutdown.signal,
        accepted: (status) => {
          accepted = true;
          observation = observation.then(async () => {
            await this.repository.advance(intake.requestId, { status });
          });
        },
      });
      await observation;
      if (!accepted)
        await this.repository.advance(intake.requestId, { status: 'unknown', reason: 'OUTCOME_UNAVAILABLE' });
    } catch (error) {
      await observation.catch(() => undefined);
      await this.repository.advance(
        intake.requestId,
        !accepted && error instanceof WorkDeliveryRejected && error.code === 'NOT_FOUND'
          ? { status: 'failed', reason: 'TARGET_UNAVAILABLE' }
          : { status: 'unknown', reason: this.shutdown.signal.aborted ? 'INTERRUPTED' : 'OUTCOME_UNAVAILABLE' },
      );
    }
  }
  async onModuleDestroy() {
    this.shutdown.abort();
    await Promise.allSettled(this.pending.values());
  }
}
