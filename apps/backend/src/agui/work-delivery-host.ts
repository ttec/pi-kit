import { lstatSync } from 'node:fs';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { VOICE_CONTRACT_HASHES, type ThreadRef, type WorkDeliveryCapability } from '@pi-kit/protocol';
import { DatabaseService } from '../db/database.service';
import { MetaRepository } from '../db/meta.repository';
import { InstanceRepository } from '../db/instance.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { WorkDeliveryContinuityService } from '../db/work-delivery-continuity.service';
import { WorkDeliveryRejected } from '../db/work-deliveries.schema';
import { loadPi } from '../pi/load-pi';
import { WorkDeliveryService } from './work-delivery.service';

const deliveryContract = VOICE_CONTRACT_HASHES.find(({ name }) => name === 'C-D')!;

@Injectable()
export class WorkDeliveryHost implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkDeliveryHost.name);
  private phase: WorkDeliveryCapability = { state: 'blocked' };
  private stopping = false;

  constructor(
    private readonly database: DatabaseService,
    private readonly instances: InstanceRepository,
    private readonly rows: ThreadsRepository,
    private readonly meta: MetaRepository,
    private readonly continuity: WorkDeliveryContinuityService,
    private readonly delivery: WorkDeliveryService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.database.ownsProfile()) return;
    try {
      if (!(await this.database.db.prepare('SELECT 1 FROM work_delivery_enrollment WHERE singleton = 1').get())) {
        try {
          lstatSync(this.continuity.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          this.phase = { state: 'unsupported', reason: 'notConfigured' };
          return;
        }
      }
      await loadPi();
      if (this.stopping || !this.database.ownsProfile()) return;
      await this.delivery.recover();
      this.phase = {
        state: 'ready',
        version: deliveryContract.version,
        sha256: deliveryContract.sha256,
        operations: ['run', 'status', 'resend', 'peer', 'voice', 'proposal'],
      };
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
  }

  async ownsTarget(target: Readonly<ThreadRef>): Promise<boolean> {
    return target.instanceId === this.instances.instanceId && !!(await this.rows.get(target.threadId));
  }
  async ownsWorkTarget(target: Readonly<ThreadRef>): Promise<boolean> {
    if (target.instanceId !== this.instances.instanceId) return false;
    const row = await this.rows.get(target.threadId);
    return !!row && (await this.meta.listWorkspaces()).some(({ cwd }) => cwd === row.cwd);
  }

  onModuleDestroy(): void {
    this.stopping = true;
  }

  private block(): void {
    this.phase = { state: 'blocked' };
    this.logger.warn('Work delivery is unavailable for this data directory.');
  }
}
