import { Module } from '@nestjs/common';
import { DbModule } from '../db/db.module';
import { HistoryMetadataRepository } from '../db/history-metadata.repository';
import { RedactionService } from '../db/redaction.service';
import { PiModule } from '../pi/pi.module';
import { TerminalModule } from '../terminal/terminal.module';
import { SnapshotsModule } from '../snapshots/snapshots.module';
import { FolderChangesModule } from '../folder-changes/folder-changes.module';
import { WorktreeService } from '../worktree/worktree.service';
import { AppSettingsController } from './app-settings.controller';
import { ChatHistoryService } from './chat-history.service';
import { HistoryCursorStore } from './history-cursors';
import { HistorySnapshots } from './history-snapshots';
import { ExternalImportsService } from './external-imports.service';
import { OutcomesController } from './outcomes.controller';
import { OutcomesService } from './outcomes.service';
import { ThreadStatusService } from './thread-status.service';
import { StoredToolOutputService } from './stored-tool-output.service';
import { ThreadsController } from './threads.controller';
import { ThreadsService } from './threads.service';
import { WorkspacesController } from './workspaces.controller';
import { WorktreeController } from './worktree.controller';
import { WorkHistorySource } from './work-history-source.service';
import { PeersModule } from '../peers/peers.module';
import { HistoryReaderService } from './history-reader.service';

/**
 * Threads and what hangs off them: the sidebar's list and status stream, the projects, the app's own settings,
 * worktrees, outcomes.
 */
@Module({
  imports: [DbModule, PiModule, TerminalModule, FolderChangesModule, SnapshotsModule, PeersModule],
  controllers: [ThreadsController, WorkspacesController, AppSettingsController, WorktreeController, OutcomesController],
  providers: [
    ThreadsService,
    ExternalImportsService,
    ThreadStatusService,
    WorktreeService,
    OutcomesService,
    WorkHistorySource,
    HistoryReaderService,
    {
      provide: HistorySnapshots,
      inject: [HistoryMetadataRepository, RedactionService],
      useFactory: async (metadata: HistoryMetadataRepository, redaction: RedactionService) =>
        new HistorySnapshots(new HistoryCursorStore(await metadata.cursorSigningKey()), () =>
          redaction.historyPolicy(),
        ),
    },
    {
      provide: ChatHistoryService,
      inject: [HistorySnapshots, WorkHistorySource],
      useFactory: (snapshots: HistorySnapshots, source: WorkHistorySource) => new ChatHistoryService(snapshots, source),
    },
    {
      provide: StoredToolOutputService,
      inject: [HistorySnapshots, WorkHistorySource],
      useFactory: (snapshots: HistorySnapshots, source: WorkHistorySource) =>
        new StoredToolOutputService(snapshots, source),
    },
  ],
  exports: [
    ThreadsService,
    ExternalImportsService,
    ThreadStatusService,
    WorktreeService,
    OutcomesService,
    ChatHistoryService,
    StoredToolOutputService,
    HistoryReaderService,
    HistorySnapshots,
  ],
})
export class ThreadsModule {}
