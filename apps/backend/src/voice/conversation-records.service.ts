import { Injectable } from '@nestjs/common';
import { VoicePluginSessionEventSchema, type VoicePluginSessionEvent } from '@pi-kit/protocol';
import { VoiceConversationReceiptRepository } from '../db/voice-conversation-receipt.repository';
import { VoiceHistoryRepository } from '../db/voice-history.repository';
import { VoiceInputRepository } from '../db/voice-input.repository';
import type { VoicePluginAuthority } from '../db/voice-session.repository';
import { VoiceStateRepository } from '../db/voice-state.repository';

type TranscriptEvent = Extract<VoicePluginSessionEvent, { type: 'transcriptUpdated' }>;

/** Internal persistence facade. T14 owns authentication, runtime lifecycle and adapter invocation. */
@Injectable()
export class ConversationRecordsService {
  private readonly partials = new Map<string, TranscriptEvent['payload']>();

  constructor(
    private readonly history: VoiceHistoryRepository,
    private readonly inputs: VoiceInputRepository,
    private readonly state: VoiceStateRepository,
    private readonly receipts: VoiceConversationReceiptRepository,
  ) {}

  submitText(authority: VoicePluginAuthority, input: unknown) {
    return this.inputs.submit(authority, input);
  }
  claimApplication(authority: VoicePluginAuthority, inputId: string) {
    return this.inputs.claimApplication(authority, inputId);
  }
  admitCheckpoint(authority: VoicePluginAuthority, writeId: string) {
    this.state.admit(authority, writeId);
  }
  saveCheckpoint(authority: VoicePluginAuthority, input: unknown) {
    return this.state.save(authority, input);
  }

  acceptRecordEvent(authority: VoicePluginAuthority, input: unknown) {
    const event = VoicePluginSessionEventSchema.parse(input);
    if (event.type !== 'transcriptUpdated' && event.type !== 'inputApplied')
      throw new Error('Lifecycle events belong to the runtime owner.');
    this.receipts.observe(authority, event);
    if (event.type === 'inputApplied') return this.inputs.applied(authority, event.payload, event);
    const receipt = this.history.transcript(authority, event.payload, event);
    const key = `${event.session.sessionId}:${event.payload.utteranceId}`;
    if (event.payload.phase === 'final') this.partials.delete(key);
    else if (event.payload.revision > (this.partials.get(key)?.revision ?? 0)) this.partials.set(key, event.payload);
    return receipt;
  }

  partial(sessionId: string, utteranceId: string) {
    const value = this.partials.get(`${sessionId}:${utteranceId}`);
    return value && { ...value };
  }

  /** Invoke only after T12 closure/recovery; pending received finals remain incomplete evidence. */
  sessionClosed(authority: VoicePluginAuthority) {
    const discarded = this.history.discardClosedReservations(authority.session);
    for (const key of this.partials.keys())
      if (key.startsWith(`${authority.session.sessionId}:`)) this.partials.delete(key);
    return discarded;
  }
}
