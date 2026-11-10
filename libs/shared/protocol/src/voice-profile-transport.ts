import { z } from 'zod';
import { VoiceWorkProposalTextSchema } from './work-delivery-rest';
import { WorkChatRefSchema } from './voice-contract-core';
import {
  FindChatsCallSchema,
  FindChatsReplySchema,
  FindInstancesCallSchema,
  FindInstancesReplySchema,
  FindProjectsCallSchema,
  FindProjectsReplySchema,
  GetChatStatusCallSchema,
  GetChatStatusReplySchema,
  ListInstancesCallSchema,
  ListInstancesReplySchema,
} from './voice-routing';
import {
  CHAT_HISTORY_LIMITS,
  GetChatHistoryCallSchema,
  GetChatHistoryReplySchema,
  HistoryPageSchema,
} from './chat-history';
import {
  VoiceCheckpointSchema,
  VoiceFinishSessionParamsSchema,
  VoicePluginSessionEventSchema,
  VoiceSavePluginStateParamsSchema,
  VoiceSessionBootstrapSchema,
  VOICE_SESSION_LIMITS,
  VoiceSubmitTextParamsSchema,
  VoiceSubmitTextResultSchema,
} from './voice-session';

export const VOICE_PROFILE_LIMITS = {
  frameBytes: VOICE_SESSION_LIMITS.stateCallBytes,
  pendingCalls: 4,
  historyCallsPerSecond: 2,
  historyCallBurst: 4,
} as const;

const v = z.literal(1);
const id = z.uuid();
const op = <Kind extends string, Shape extends z.ZodRawShape>(kind: Kind, fields: Shape) =>
  z.strictObject({ v, kind: z.literal(kind), ...fields });

export const VoiceProfileWorkReadCallSchema = z
  .discriminatedUnion('op', [
    ListInstancesCallSchema,
    FindInstancesCallSchema,
    FindProjectsCallSchema,
    FindChatsCallSchema.safeExtend({
      params: FindChatsCallSchema.shape.params.safeExtend({ type: z.literal('work') }).meta({ id: undefined }),
    }).meta({ id: undefined }),
    GetChatStatusCallSchema.safeExtend({
      params: z.strictObject({ chatRef: WorkChatRefSchema }),
    }).meta({ id: undefined }),
  ])
  .meta({ id: 'VoiceProfileWorkReadCall' });

export const VoiceProfileWorkReadReplySchema = z
  .union([
    ListInstancesReplySchema,
    FindInstancesReplySchema,
    FindProjectsReplySchema,
    FindChatsReplySchema,
    GetChatStatusReplySchema,
  ])
  .meta({ id: 'VoiceProfileWorkReadReply' });

export type VoiceProfileWorkReadCall = z.infer<typeof VoiceProfileWorkReadCallSchema>;
export type VoiceProfileWorkReadReply = z.infer<typeof VoiceProfileWorkReadReplySchema>;

const start = VoiceSessionBootstrapSchema.shape;
const checkpoint = VoiceSavePluginStateParamsSchema.shape;
export const VoiceProfileHostMessageSchema = z
  .discriminatedUnion('kind', [
    op('historySnapshot', { page: HistoryPageSchema }),
    op('checkpointSnapshot', { checkpoint: VoiceCheckpointSchema }),
    op('start', {
      session: start.session,
      effectiveConfig: start.effectiveConfig,
      configRevision: start.configRevision,
      historyHeadSeq: start.historyHeadSeq,
      credential: z.string().min(1).max(16_384),
    }),
    op('input', {
      callId: id,
      input: VoiceSubmitTextResultSchema.extend({ text: VoiceSubmitTextParamsSchema.shape.text }),
    }),
    op('historyReply', { reply: GetChatHistoryReplySchema }),
    op('workReadReply', { reply: VoiceProfileWorkReadReplySchema }),
    op('workProposalReply', { callId: id, staged: z.boolean() }),
    op('flush', {
      callId: id,
      endId: VoiceFinishSessionParamsSchema.shape.endId,
      writeId: checkpoint.writeId,
      expectedRevision: checkpoint.expectedRevision,
      throughHistorySeq: checkpoint.throughHistorySeq,
    }),
  ])
  .meta({ id: 'VoiceProfileHostMessage' });

export const VoiceProfileSidecarMessageSchema = z
  .discriminatedUnion('kind', [
    op('event', { event: VoicePluginSessionEventSchema }),
    op('applied', { callId: id, event: VoicePluginSessionEventSchema }),
    op('notApplied', { callId: id }),
    op('readHistory', { call: GetChatHistoryCallSchema }),
    op('workRead', { call: VoiceProfileWorkReadCallSchema }),
    op('readCurrentWorkHistory', {
      callId: id,
      count: z.number().int().min(1).max(CHAT_HISTORY_LIMITS.pageItems),
    }),
    op('proposeCurrentWork', { callId: id, text: VoiceWorkProposalTextSchema }),
    op('interrupt', {}),
    op('flushed', {
      callId: id,
      checkpoint: VoiceSavePluginStateParamsSchema,
      finish: VoiceFinishSessionParamsSchema,
    }),
  ])
  .meta({ id: 'VoiceProfileSidecarMessage' });

export type VoiceProfileHostMessage = z.infer<typeof VoiceProfileHostMessageSchema>;
