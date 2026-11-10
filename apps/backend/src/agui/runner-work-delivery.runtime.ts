import { Injectable, Optional } from '@nestjs/common';
import { ThreadsRepository } from '../db/threads.repository';
import { WorkDeliveryRejected } from '../db/work-deliveries.schema';
import { PiSessionService } from '../pi/pi-session.service';
import { AguiService } from './agui.service';
import { WorkDeliveryRuntime, type WorkRuntimeRun } from './work-delivery.service';

/** Bridges the register to the existing agent and runner. */
@Injectable()
export class RunnerWorkDeliveryRuntime extends WorkDeliveryRuntime {
  constructor(
    private readonly agui: AguiService,
    private readonly sessions: PiSessionService,
    @Optional() private readonly threads?: ThreadsRepository,
  ) {
    super();
  }

  assertAvailable(): void {
    this.sessions.assertWorkDeliveryAvailable();
  }

  run(work: WorkRuntimeRun): Promise<void> {
    if (!this.threads) return this.agui.runTrackedWork(work);
    const { threadId } = work.intake.threadRef;
    const row = this.threads.get(threadId);
    if (!row) throw new WorkDeliveryRejected('NOT_FOUND');
    const assertTarget = () => {
      const current = this.threads?.get(threadId);
      if (!current || current.createdAt !== row.createdAt || current.cwd !== row.cwd)
        throw new WorkDeliveryRejected('NOT_FOUND');
    };
    return this.agui.runTrackedWork({
      ...work,
      assertTarget,
      claim: (artifact) => {
        assertTarget();
        return work.claim(artifact);
      },
    });
  }
}
