import { Injectable } from '@nestjs/common';
import {
  VoiceStartSessionParamsSchema,
  type SessionRef,
  type VoiceChatRef,
  VoiceEndSessionParamsSchema,
  VoiceFinishSessionParamsSchema,
} from '@pi-kit/protocol';
import { z } from 'zod';
import { VoiceSessionRepository, type VoicePluginAuthority } from '../db/voice-session.repository';

/** T14 supplies authenticated host context separately from caller payload and owns timers/revocation wiring. */
@Injectable()
export class VoiceSessionService {
  constructor(private readonly sessions: VoiceSessionRepository) {}

  start(input: z.infer<typeof VoiceStartSessionParamsSchema>, host: { surfaceId: string }) {
    const request = VoiceStartSessionParamsSchema.parse(input);
    if (request.surfaceId !== host.surfaceId) throw new Error('The start belongs to another surface.');
    return this.sessions.start(request);
  }
  status(ref: VoiceChatRef) {
    return this.sessions.status(ref);
  }
  ready(host: VoicePluginAuthority) {
    return this.sessions.ready(host);
  }
  heartbeat(host: VoicePluginAuthority) {
    return this.sessions.heartbeat(host);
  }
  fail(host: VoicePluginAuthority) {
    return this.sessions.fail(host);
  }
  end(session: SessionRef, input: z.infer<typeof VoiceEndSessionParamsSchema>, host: { surfaceId: string }) {
    return this.sessions.end(session, host.surfaceId, VoiceEndSessionParamsSchema.parse(input));
  }
  finish(input: z.infer<typeof VoiceFinishSessionParamsSchema>, host: VoicePluginAuthority) {
    return this.sessions.finish(host, VoiceFinishSessionParamsSchema.parse(input));
  }
  maintain() {
    this.sessions.maintain();
  }
  recover() {
    this.sessions.recover();
  }
}
