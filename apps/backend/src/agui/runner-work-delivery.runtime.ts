import { Injectable } from '@nestjs/common';
import { PiSessionService } from '../pi/pi-session.service';
import { AguiService } from './agui.service';
import { WorkDeliveryRuntime, type WorkRuntimeRun } from './work-delivery.service';

/** Bridges the register to the existing agent and runner. */
@Injectable()
export class RunnerWorkDeliveryRuntime extends WorkDeliveryRuntime {
  constructor(
    private readonly agui: AguiService,
    private readonly sessions: PiSessionService,
  ) {
    super();
  }

  assertAvailable(): void {
    this.sessions.assertWorkDeliveryAvailable();
  }

  run(work: WorkRuntimeRun): Promise<void> {
    return this.agui.runTrackedWork(work);
  }
}
