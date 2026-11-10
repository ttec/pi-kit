import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import { McpModule } from '../mcp/mcp.module';
import { PiModule } from '../pi/pi.module';
import { PeersModule } from '../peers/peers.module';
import { SnapshotsModule } from '../snapshots/snapshots.module';
import { ThreadsModule } from '../threads/threads.module';
import { AguiController } from './agui.controller';
import { AguiService } from './agui.service';
import { PiAgentRunner } from './pi-agent-runner';
import { GenUiSandboxController } from './genui-sandbox.controller';
import { RunnerWorkDeliveryRuntime } from './runner-work-delivery.runtime';
import { WorkDeliveryConfirmations } from './work-delivery-confirmations';
import { WorkDeliveryController } from './work-delivery.controller';
import { WorkPeerDelivery } from './work-peer-delivery';
import { WorkDeliveryHost } from './work-delivery-host';
import {
  WorkDeliveryRuntime,
  WorkDeliveryService,
  WorkRetryIssuer,
  unavailableWorkRetryIssuer,
} from './work-delivery.service';

/**
 * The AG-UI module: CopilotKit's runtime route (`AguiController`, `AguiService`), the `PiAgentRunner` that runs pi
 * behind it, and the generated UI sandbox frame. The service and the runner are exported so a run can also start
 * without a browser.
 */
@Module({
  imports: [PiModule, DbModule, ThreadsModule, McpModule, SnapshotsModule, PeersModule],
  controllers: [AguiController, GenUiSandboxController, WorkDeliveryController],
  providers: [
    AguiService,
    PiAgentRunner,
    WorkDeliveryService,
    WorkDeliveryHost,
    WorkDeliveryConfirmations,
    WorkPeerDelivery,
    { provide: WorkDeliveryRuntime, useClass: RunnerWorkDeliveryRuntime },
    { provide: WorkRetryIssuer, useValue: unavailableWorkRetryIssuer },
  ],
  // `AguiService.runHeadless` starts a run without a browser (a skill verification thread); the runner takes the `pi-bg` agent's runner.
  exports: [AguiService, PiAgentRunner, WorkDeliveryService, WorkDeliveryHost, WorkPeerDelivery],
})
export class AguiModule {}
