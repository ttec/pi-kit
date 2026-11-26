import { Injectable } from '@nestjs/common';
import { ThreadsRepository } from '../db/threads.repository';
import { WorkDeliveryRejected } from '../db/work-deliveries.schema';
import { AguiService } from './agui.service';
import { WorkDeliveryRuntime, type WorkRuntimeRun } from './work-delivery.service';
@Injectable()
export class RunnerWorkDeliveryRuntime extends WorkDeliveryRuntime {
  constructor(
    private readonly agui: AguiService,
    private readonly threads: ThreadsRepository,
  ) {
    super();
  }
  async run(work: WorkRuntimeRun): Promise<void> {
    work.signal.throwIfAborted();
    const row = await this.threads.get(work.intake.threadRef.threadId);
    if (!row) throw new WorkDeliveryRejected('NOT_FOUND');
    await this.agui.runTrackedWork(work);
  }
}
