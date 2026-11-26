import { z } from 'zod';
import { VoiceDebugPluginStepSchema } from './voice-debug';
import {
  VoiceContextFreeErrorSchema,
  VoiceDateTimeOutputSchema,
  VoiceThreadRefSchema,
  WorkChatRefSchema,
  voiceReplySchema,
} from './voice-contract-core';
import {
  FindChatsCallSchema,
  VoiceChatsPageSchema,
  VOICE_ROUTING_LIMITS,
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
  VoiceCaptionPartialSchema,
  VoiceCheckpointSchema,
  VoiceFinishSessionParamsSchema,
  VoiceMicrophoneFinalEventSchema,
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

const v = z.literal(2);
const id = z.uuid();
const op = <Kind extends string, Shape extends z.ZodRawShape>(kind: Kind, fields: Shape) =>
  z.strictObject({ v, kind: z.literal(kind), ...fields });

export const VoiceProfileWorkReadCallSchema = z
  .discriminatedUnion('op', [
    ListInstancesCallSchema,
    FindInstancesCallSchema,
    FindProjectsCallSchema,
    FindChatsCallSchema.safeExtend({
      params: FindChatsCallSchema.shape.params
        .safeExtend({
          type: z.literal('work'),
          includeArchived: z.literal(true).optional(),
        })
        .meta({ id: undefined }),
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
    voiceReplySchema(
      VoiceChatsPageSchema.safeExtend({
        items: VoiceChatsPageSchema.shape.items.element.options[0]
          .safeExtend({
            lastUsedAt: VoiceDateTimeOutputSchema.optional(),
            archived: z.boolean().optional(),
          })
          .array()
          .max(VOICE_ROUTING_LIMITS.pageItems),
      }).meta({ id: undefined }),
      VoiceContextFreeErrorSchema,
    ),
    GetChatStatusReplySchema,
  ])
  .meta({ id: 'VoiceProfileWorkReadReply' });

export type VoiceProfileWorkReadCall = z.infer<typeof VoiceProfileWorkReadCallSchema>;
export type VoiceProfileWorkReadReply = z.infer<typeof VoiceProfileWorkReadReplySchema>;

const workName = z.string().min(1).max(200);
const workTarget = {
  thread: workName.optional(),
  project: workName.optional(),
  clarificationId: id.optional(),
  targetRef: VoiceThreadRefSchema.optional(),
  targetUnresolved: z.literal(true).optional(),
};
const workAssignment = {
  text: VoiceSubmitTextParamsSchema.shape.text.optional(),
  reference: z.string().min(1).max(100).optional(),
};
export const VoiceProfileWorkActionTurnSchema = z.strictObject({ source: z.enum(['typed', 'microphone']), id });
const actionEvidence = z.string().min(1).max(400).optional();
export const VoiceProfileWorkActionSchema = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('createWorkThread'),
    evidence: actionEvidence,
    project: workName.optional(),
    title: workName.optional(),
    placement: z.enum(['local', 'worktree']).optional(),
    activation: z.enum(['activate', 'ask']).optional(),
    ...workAssignment,
  }),
  z.strictObject({
    name: z.literal('sendWorkMessage'),
    evidence: actionEvidence,
    question: z.literal(true).optional(),
    ...workTarget,
    ...workAssignment,
    continuation: z
      .strictObject({
        turn: VoiceProfileWorkActionTurnSchema,
        evidence: z.string().min(1).max(400),
      })
      .optional(),
    propose: z.literal(true).optional(),
  }),
  z.strictObject({
    name: z.literal('resolveProposedSend'),
    evidence: actionEvidence,
    clarificationId: id,
    send: z.boolean(),
  }),
  z.strictObject({
    name: z.literal('renameWorkThread'),
    evidence: actionEvidence,
    ...workTarget,
    title: workName.optional(),
  }),
  z.strictObject({ name: z.literal('focusWorkThread'), evidence: actionEvidence, ...workTarget }),
  z.strictObject({ name: z.literal('forkWorkThread'), evidence: actionEvidence, ...workTarget }),
  z.strictObject({ name: z.literal('cloneWorkThread'), evidence: actionEvidence, ...workTarget }),
  z.strictObject({ name: z.literal('restoreWorkThread'), evidence: actionEvidence, ...workTarget }),
  z.strictObject({
    name: z.literal('archiveWorkThread'),
    evidence: actionEvidence,
    ...workTarget,
    disposition: z.enum(['keep', 'remove']).optional(),
  }),
  z.strictObject({
    name: z.literal('deleteWorkThread'),
    evidence: actionEvidence,
    ...workTarget,
    disposition: z.enum(['keep', 'remove']).optional(),
  }),
  z.strictObject({
    name: z.literal('syncWorktree'),
    evidence: actionEvidence,
    ...workTarget,
    strategy: z.enum(['merge', 'rebase']).optional(),
  }),
  z.strictObject({ name: z.literal('mergeWorktree'), evidence: actionEvidence, ...workTarget }),
  z.strictObject({
    name: z.literal('moveWorkThreadIntoWorktree'),
    evidence: actionEvidence,
    ...workTarget,
    branch: workName.optional(),
  }),
  z.strictObject({
    name: z.literal('createWorktreeBranch'),
    evidence: actionEvidence,
    ...workTarget,
    branch: workName.optional(),
  }),
  z.strictObject({ name: z.literal('handOffWorkThreadToLocal'), evidence: actionEvidence, ...workTarget }),
  z.strictObject({
    name: z.literal('resolveCreatedThreadActivation'),
    evidence: actionEvidence,
    clarificationId: id,
    activate: z.boolean(),
  }),
  z.strictObject({ name: z.literal('confirmWorkAction'), evidence: actionEvidence, pendingId: id }),
  z.strictObject({ name: z.literal('cancelWorkAction'), evidence: actionEvidence, pendingId: id }),
  z.strictObject({
    name: z.literal('answerWorkQuestion'),
    evidence: actionEvidence,
    questionId: id,
    answer: z.string().min(1).max(2000),
    choice: z.number().int().min(1).max(12).optional(),
  }),
]);
export const VoiceProfilePendingWorkActionSchema = z.strictObject({
  id,
  action: z.enum(['archive', 'delete', 'sync', 'merge', 'move', 'branch', 'handoff']),
  summary: z.string().min(1).max(1500),
  originalTurn: z.strictObject({ id: z.string().min(1).max(256), text: VoiceSubmitTextParamsSchema.shape.text }),
  scope: z.strictObject({
    thread: z.string().min(1).max(240),
    project: z.string().min(1).max(500),
    computer: z.string().min(1).max(240),
    branch: workName.optional(),
    disposition: z.enum(['keep', 'remove']).optional(),
    strategy: z.enum(['merge', 'rebase']).optional(),
    worktreeRemoval: z.enum(['ask', 'now', 'after-7-days', 'never']).optional(),
  }),
});
export const VoiceProfileWorkActionResultSchema = z.strictObject({
  requestId: z.uuid().optional(),
  status: z.enum([
    'done',
    'queued',
    'submitted',
    'placementPending',
    'instructionRequired',
    'unavailable',
    'ambiguous',
    'unknown',
    'confirmationRequired',
    'cancelled',
    'stale',
    'useApp',
    'conflict',
  ]),
  message: z.string().min(1).max(1500).optional(),
  pending: VoiceProfilePendingWorkActionSchema.optional(),
  threadRef: VoiceThreadRefSchema.optional(),
  threadTitle: workName.optional(),
  error: VoiceContextFreeErrorSchema.optional(),
  stages: z
    .strictObject({
      creation: z.literal('done'),
      placement: z.enum(['pending', 'ready']).optional(),
      activation: z.enum(['done', 'pending', 'conflict', 'unavailable']).optional(),
      delivery: z.enum(['queued', 'submitted', 'unavailable', 'unknown']).optional(),
    })
    .optional(),
  clarification: z
    .strictObject({
      id,
      field: z.enum(['thread', 'text', 'title', 'branch', 'activation', 'send']),
    })
    .optional(),
  sendProposal: z
    .strictObject({
      threadTitle: workName,
      projectName: workName,
      text: z.string().min(1).max(1000),
    })
    .optional(),
});
export type VoiceProfileWorkAction = z.infer<typeof VoiceProfileWorkActionSchema>;
export type VoiceProfileWorkActionTurn = z.infer<typeof VoiceProfileWorkActionTurnSchema>;
export type VoiceProfileWorkActionResult = z.infer<typeof VoiceProfileWorkActionResultSchema>;

const start = VoiceSessionBootstrapSchema.shape;
const checkpoint = VoiceSavePluginStateParamsSchema.shape;
const workOrigin = {
  requestId: z.uuid().optional(),
  threadRef: VoiceThreadRefSchema,
  title: z.string().min(1).max(200),
};
const workQuestion = z.strictObject({
  questionId: id.optional(),
  pending: z.boolean().optional(),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  text: z.string().max(500),
  options: z.array(z.string().min(1).max(120)).min(1).max(12).optional(),
});
export const VoiceProfileWorkFeedbackSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('completed'), ...workOrigin, summary: z.string().max(500) }),
  z.strictObject({ status: z.literal('failed'), ...workOrigin, summary: z.string().max(500) }),
  z.strictObject({ status: z.literal('inputNeeded'), ...workOrigin, questions: z.array(workQuestion).min(1).max(4) }),
]);
export type VoiceProfileWorkFeedback = z.infer<typeof VoiceProfileWorkFeedbackSchema>;
const workContext = z
  .array(z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(1000) }))
  .max(12);
export type VoiceProfileWorkContext = z.infer<typeof workContext>;
const workTargetUpdate = z.strictObject({
  title: z.string().max(200),
  project: z.string().max(200),
  origin: z.enum(['ui', 'model']),
});
export type VoiceProfileWorkTargetUpdate = z.infer<typeof workTargetUpdate>;
const workDecision = z.strictObject({
  relevance: z.enum(['quiet', 'important']),
  speech: z.string().min(1).max(1500).optional(),
});
export const VoiceProfileWorkEventSchema = z.strictObject({
  requestId: z.uuid().optional(),
  eventId: id,
  sequence: z.number().int().positive(),
  feedback: VoiceProfileWorkFeedbackSchema,
  accepted: z.boolean(),
  presented: z.boolean(),
  decision: workDecision.optional(),
});
export const VoiceProfileWorkEventsRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('activeTarget') }),
  z.strictObject({ op: z.literal('questions') }),
  z.strictObject({
    op: z.literal('list'),
    afterSequence: z.number().int().nonnegative().optional(),
    pendingOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(32).optional(),
  }),
  z.strictObject({ op: z.literal('accept'), eventId: id }),
  z.strictObject({ op: z.literal('presented'), eventId: id }),
  z.strictObject({ op: z.literal('decide'), eventId: id, ...workDecision.shape }),
]);
export const VoiceProfileWorkEventsResultSchema = z.union([
  z.strictObject({ targetRef: VoiceThreadRefSchema.nullable() }),
  z.strictObject({
    questions: z
      .array(
        z.strictObject({
          questionId: id,
          title: workName,
          text: z.string().max(500),
          options: z.array(z.string().min(1).max(120)).max(12).optional(),
        }),
      )
      .max(12),
    complete: z.boolean(),
  }),
  z.strictObject({ events: z.array(VoiceProfileWorkEventSchema).max(32) }),
  z.strictObject({ accepted: z.boolean() }),
]);
export type VoiceProfileWorkEvent = z.infer<typeof VoiceProfileWorkEventSchema>;
export type VoiceProfileWorkEventsRequest = z.infer<typeof VoiceProfileWorkEventsRequestSchema>;
export type VoiceProfileWorkEventsResult = z.infer<typeof VoiceProfileWorkEventsResultSchema>;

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
      voiceDebug: z.literal(true).optional(),
    }),
    op('input', {
      callId: id,
      input: VoiceSubmitTextResultSchema.extend({
        text: VoiceSubmitTextParamsSchema.shape.text,
      }),
    }),
    op('historyReply', { reply: GetChatHistoryReplySchema }),
    op('workReadReply', { reply: VoiceProfileWorkReadReplySchema }),
    op('workActionReply', { callId: id, result: VoiceProfileWorkActionResultSchema }),
    op('workEvent', { event: VoiceProfileWorkEventSchema, context: workContext }),
    op('workTargetChanged', { target: workTargetUpdate }),
    op('workEventsReply', { callId: id, result: VoiceProfileWorkEventsResultSchema }),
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
    op('caption', { session: start.session, update: VoiceCaptionPartialSchema }),
    op('debugStep', {
      session: start.session,
      turn: VoiceProfileWorkActionTurnSchema,
      step: VoiceDebugPluginStepSchema,
    }),
    op('microphoneFinal', { event: VoiceMicrophoneFinalEventSchema }),
    op('applied', { callId: id, event: VoicePluginSessionEventSchema }),
    op('notApplied', { callId: id }),
    op('readHistory', { call: GetChatHistoryCallSchema }),
    op('workRead', { call: VoiceProfileWorkReadCallSchema }),
    op('workAction', { callId: id, turn: VoiceProfileWorkActionTurnSchema, action: VoiceProfileWorkActionSchema }),
    op('workActionInterrupted', { turn: VoiceProfileWorkActionTurnSchema }),
    op('workEvents', { callId: id, request: VoiceProfileWorkEventsRequestSchema }),
    op('readCurrentWorkHistory', {
      callId: id,
      count: z.number().int().min(1).max(CHAT_HISTORY_LIMITS.pageItems),
    }),
    op('interrupt', {}),
    op('flushed', {
      callId: id,
      checkpoint: VoiceSavePluginStateParamsSchema,
      finish: VoiceFinishSessionParamsSchema,
    }),
  ])
  .meta({ id: 'VoiceProfileSidecarMessage' });

export type VoiceProfileHostMessage = z.infer<typeof VoiceProfileHostMessageSchema>;
