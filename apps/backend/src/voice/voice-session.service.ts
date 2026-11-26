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

  async start(input: z.infer<typeof VoiceStartSessionParamsSchema>, host: { surfaceId: string }) {
    const request = VoiceStartSessionParamsSchema.parse(input);
    if (request.surfaceId !== host.surfaceId) throw new Error('The start belongs to another surface.');
    return await this.sessions.start(request);
  }
  async status(ref: VoiceChatRef) {
    return await this.sessions.status(ref);
  }
  async ready(host: VoicePluginAuthority) {
    return await this.sessions.ready(host);
  }
  async heartbeat(host: VoicePluginAuthority) {
    return await this.sessions.heartbeat(host);
  }
  async fail(host: VoicePluginAuthority) {
    return await this.sessions.fail(host);
  }
  async end(session: SessionRef, input: z.infer<typeof VoiceEndSessionParamsSchema>, host: { surfaceId: string }) {
    return await this.sessions.end(session, host.surfaceId, VoiceEndSessionParamsSchema.parse(input));
  }
  async finish(input: z.infer<typeof VoiceFinishSessionParamsSchema>, host: VoicePluginAuthority) {
    return await this.sessions.finish(host, VoiceFinishSessionParamsSchema.parse(input));
  }
  async maintain() {
    await this.sessions.maintain();
  }
  async recover() {
    await this.sessions.recover();
  }
}
