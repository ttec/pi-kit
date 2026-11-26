import { RoomParticipantsRepository } from './room-participants.repository';
import { Module } from '@nestjs/common';
import type { BackendConfig } from '../app/config';
import { CONFIG } from '../app/config.token';
import { AttendantRepository } from './attendant.repository';
import { ChangesRepository } from './changes.repository';
import { DatabaseService } from './database.service';
import { EventLogRepository } from './event-log.repository';
import { FeedbackRepository } from './feedback.repository';
import { HistoryMetadataRepository } from './history-metadata.repository';
import { LeasesRepository } from './leases.repository';
import { MetaRepository } from './meta.repository';
import { InstanceRepository } from './instance.repository';
import { PeersRepository } from './peers.repository';
import { OutcomesRepository } from './outcomes.repository';
import { RedactionService } from './redaction.service';
import { SignalsRepository } from './signals.repository';
import { AgentSpansRepository } from './agent-spans.repository';
import { SkillDraftsRepository } from './skill-drafts.repository';
import { SkillUsesRepository } from './skill-uses.repository';
import { MaintenanceRepository } from './maintenance.repository';
import { TerminalReplayRepository } from './terminal-replay.repository';
import { ThreadProtectionRepository } from './thread-protection.repository';
import { RoomsRepository } from './rooms.repository';
import { RoomPlaybooksRepository } from './room-playbooks.repository';
import { RoomRunsRepository } from './room-runs.repository';
import { A2aTasksRepository } from './a2a-tasks.repository';
import { A2aAgentsRepository } from './a2a-agents.repository';
import { ThreadsRepository } from './threads.repository';
import { VoiceChatsRepository } from './voice-chats.repository';
import { PluginConfigRepository } from './plugin-config.repository';
import { VOICE_SESSION_CLOCK, VoiceSessionWriteGuard } from './voice-session-write-guard';
import { VoiceHistoryRepository } from './voice-history.repository';
import { VoiceInputRepository } from './voice-input.repository';
import { VoiceStateRepository } from './voice-state.repository';
import { VoiceConversationReceiptRepository } from './voice-conversation-receipt.repository';
import { VoiceSessionReceiptReader } from './voice-session-receipts';
import { VoiceSessionRepository } from './voice-session.repository';
import { WorkDeliveryContinuityService } from './work-delivery-continuity.service';
import { WorkDeliveriesRepository } from './work-deliveries.repository';
import { VoiceWorkEventsRepository } from './voice-work-events.repository';
import { RoomPhoneRepository } from './room-phone.repository';
import { RoomAssistantRepository } from './room-assistant.repository';

/**
 * The database: `DatabaseService`, opened from the config, the repositories that each own a
 * table or two, and the redaction that runs before text is kept. Every module that touches a table imports it.
 */
@Module({
  providers: [
    {
      provide: DatabaseService,
      inject: [CONFIG],
      useFactory: (config: BackendConfig) => DatabaseService.create(config),
    },
    ThreadsRepository,
    HistoryMetadataRepository,
    VoiceChatsRepository,
    PluginConfigRepository,
    { provide: VOICE_SESSION_CLOCK, useValue: { now: () => Date.now() } },
    VoiceSessionWriteGuard,
    VoiceHistoryRepository,
    VoiceInputRepository,
    VoiceStateRepository,
    VoiceConversationReceiptRepository,
    WorkDeliveryContinuityService,
    WorkDeliveriesRepository,
    VoiceWorkEventsRepository,
    { provide: VoiceSessionReceiptReader, useExisting: VoiceConversationReceiptRepository },
    {
      provide: VoiceSessionRepository,
      inject: [DatabaseService, VoiceSessionWriteGuard, VoiceSessionReceiptReader],
      useFactory: (database: DatabaseService, guard: VoiceSessionWriteGuard, receipts: VoiceSessionReceiptReader) =>
        new VoiceSessionRepository(database, guard, receipts),
    },
    EventLogRepository,
    MetaRepository,
    InstanceRepository,
    PeersRepository,
    ChangesRepository,
    FeedbackRepository,
    AttendantRepository,
    RedactionService,
    TerminalReplayRepository,
    LeasesRepository,
    OutcomesRepository,
    SkillDraftsRepository,
    SkillUsesRepository,
    SignalsRepository,
    AgentSpansRepository,
    MaintenanceRepository,
    ThreadProtectionRepository,
    RoomsRepository,
    RoomPlaybooksRepository,
    RoomRunsRepository,
    A2aTasksRepository,
    A2aAgentsRepository,
    RoomPhoneRepository,
    RoomAssistantRepository,
    RoomParticipantsRepository,
  ],
  exports: [
    DatabaseService,
    ThreadsRepository,
    HistoryMetadataRepository,
    VoiceChatsRepository,
    PluginConfigRepository,
    VoiceSessionWriteGuard,
    VoiceHistoryRepository,
    VoiceInputRepository,
    VoiceStateRepository,
    VoiceConversationReceiptRepository,
    WorkDeliveryContinuityService,
    WorkDeliveriesRepository,
    VoiceWorkEventsRepository,
    VoiceSessionReceiptReader,
    VoiceSessionRepository,
    EventLogRepository,
    MetaRepository,
    InstanceRepository,
    PeersRepository,
    ChangesRepository,
    FeedbackRepository,
    AttendantRepository,
    RedactionService,
    TerminalReplayRepository,
    LeasesRepository,
    OutcomesRepository,
    SkillDraftsRepository,
    SkillUsesRepository,
    SignalsRepository,
    AgentSpansRepository,
    ThreadProtectionRepository,
    RoomsRepository,
    RoomPlaybooksRepository,
    RoomRunsRepository,
    A2aTasksRepository,
    A2aAgentsRepository,
    RoomPhoneRepository,
    RoomAssistantRepository,
    RoomParticipantsRepository,
  ],
})
export class DbModule {}
