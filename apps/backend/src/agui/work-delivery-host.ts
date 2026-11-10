import { lstatSync } from 'node:fs';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { VOICE_CONTRACT_HASHES, type ThreadRef, type WorkDeliveryCapability } from '@pi-kit/protocol';
import { DatabaseService } from '../db/database.service';
import { MetaRepository } from '../db/meta.repository';
import { InstanceRepository } from '../db/instance.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { WorkDeliveriesRepository } from '../db/work-deliveries.repository';
import { WorkDeliveryContinuityService } from '../db/work-delivery-continuity.service';
import { WorkDeliveryRejected } from '../db/work-deliveries.schema';
import { loadPi } from '../pi/load-pi';
import { ThreadsService } from '../threads/threads.service';
import { PiAgentRunner } from './pi-agent-runner';
import { WorkDeliveryRuntime, WorkDeliveryService } from './work-delivery.service';

const deliveryContract = VOICE_CONTRACT_HASHES.find(({ name }) => name === 'C-D')!;

@Injectable()
export class WorkDeliveryHost implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkDeliveryHost.name);
  private phase: WorkDeliveryCapability = { state: 'blocked' };
  private wakeRequested = false;
  private draining?: Promise<void>;
  private leaveDeleted?: () => void;
  private stopping = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly instances: InstanceRepository,
    private readonly rows: ThreadsRepository,
    private readonly meta: MetaRepository,
    private readonly threads: ThreadsService,
    private readonly register: WorkDeliveriesRepository,
    private readonly continuity: WorkDeliveryContinuityService,
    private readonly runtime: WorkDeliveryRuntime,
    private readonly delivery: WorkDeliveryService,
    private readonly runner: PiAgentRunner,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.runner.rejectTrackedLegacyRequests((id) => this.register.knowsRequest(id));
    if (!this.database.ownsProfile()) return;
    try {
      if (!this.database.db.prepare('SELECT 1 FROM work_delivery_enrollment WHERE singleton = 1').get()) {
        try {
          lstatSync(this.continuity.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          this.phase = { state: 'unsupported', reason: 'notConfigured' };
          return;
        }
      }
      // An attestation alone is not proof that the actual selected SDK imported.
      const pi = await loadPi();
      if (this.stopping || !this.database.ownsProfile()) return;
      if (!pi.workDeliveryVerified) {
        this.block();
        return;
      }
      this.runtime.assertAvailable();
      this.delivery.recover();
      this.delivery.setReplacementWake(() => this.wake());
      this.leaveDeleted = this.threads.onDeleted((threadId) => {
        try {
          this.retireMissing({ instanceId: this.instances.instanceId, threadId });
        } catch {
          this.block();
        }
      });
      this.phase = {
        state: 'ready',
        version: deliveryContract.version,
        sha256: deliveryContract.sha256,
        operations: ['run', 'status', 'confirmation', 'peer', 'voice', 'proposal'],
      };
      this.wake();
    } catch {
      this.block();
    }
  }

  capability(): WorkDeliveryCapability {
    if (this.phase.state !== 'ready') return this.phase;
    try {
      this.assertAvailable();
      return this.phase;
    } catch {
      this.block();
      return this.phase;
    }
  }

  assertAvailable(): void {
    if (this.stopping || this.phase.state !== 'ready' || !this.database.ownsProfile())
      throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
    this.runtime.assertAvailable();
    this.register.assertAvailable();
  }

  ownsTarget(target: Readonly<ThreadRef>): boolean {
    return target.instanceId === this.instances.instanceId && this.rows.get(target.threadId) !== undefined;
  }

  ownsWorkTarget(target: Readonly<ThreadRef>): boolean {
    if (target.instanceId !== this.instances.instanceId) return false;
    const row = this.rows.get(target.threadId);
    return !!row && this.meta.listWorkspaces().some(({ cwd }) => cwd === row.cwd);
  }

  wake(): void {
    this.wakeRequested = true;
    if (this.draining || this.stopping || this.phase.state !== 'ready') return;
    this.draining = Promise.resolve()
      .then(async () => {
        while (this.wakeRequested && !this.stopping) {
          this.wakeRequested = false;
          this.assertAvailable();
          for (const intake of this.register.queued()) {
            if (this.stopping) return;
            const target = intake.threadRef;
            if (this.retireMissing(target)) continue;
            try {
              await this.delivery.dispatchQueued(intake);
            } catch {
              if (this.stopping) return;
              this.retireMissing(target);
              this.logger.warn('A tracked work handoff stopped. The register retains its latest delivery evidence.');
            }
          }
        }
      })
      .catch(() => this.block())
      .finally(() => {
        this.draining = undefined;
        if (this.wakeRequested && !this.stopping && this.phase.state === 'ready') this.wake();
      });
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.leaveDeleted?.();
    await this.draining;
  }

  private retireMissing(target: ThreadRef): boolean {
    if (this.ownsTarget(target)) return false;
    this.delivery.retireTarget(target, (candidate) => {
      if (candidate.instanceId !== this.instances.instanceId || this.ownsTarget(candidate))
        throw new WorkDeliveryRejected('NOT_FOUND');
      return true;
    });
    return true;
  }

  private block(): void {
    this.phase = { state: 'blocked' };
    this.logger.warn('Durable work delivery is unavailable for this data directory.');
  }
}
