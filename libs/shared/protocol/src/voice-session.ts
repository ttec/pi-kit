import { z } from 'zod';
import { CHAT_HISTORY_LIMITS, HistoryPageSchema } from './chat-history';
import {
  SessionRefSchema,
  SessionStatusViewSchema,
  utf8Length,
  VOICE_CONTROL_MAX_BYTES,
  VOICE_PROTOCOL_VERSION,
  voiceCallSchema,
  VoiceChatRefSchema,
  VoiceContextFreeErrorSchema,
  VoiceCursorSchema,
  VoiceDateTimeOutputSchema,
  VoiceGenerationSchema,
  VoiceIdSchema,
  voiceReplySchema,
  VoiceRevisionConflictErrorSchema,
  VoiceRevisionSchema,
  VoiceSessionConflictErrorSchema,
  voiceTextSchema,
} from './voice-contract-core';
import { boundedVoiceJson, VOICE_JSON_MAX_DEPTH, voiceJsonObjectSchema } from './voice-json';
import { VoicePluginConfigValuesSchema, VoicePluginIdSchema } from './voice-plugin';

const textBytes = 64 * 1024;
const stateBytes = 4 * 1024 * 1024;
const stateCallBytes = stateBytes + VOICE_CONTROL_MAX_BYTES;
const bootstrapBytes = stateCallBytes + CHAT_HISTORY_LIMITS.replyBytes;

export const VOICE_SESSION_LIMITS = {
  textBytes,
  controlBytes: VOICE_CONTROL_MAX_BYTES,
  stateBytes,
  stateCallBytes,
  bootstrapBytes,
  jsonMaxDepth: VOICE_JSON_MAX_DEPTH,
  startingSeconds: 20,
  heartbeatIntervalSeconds: 5,
  heartbeatTimeoutSeconds: 20,
  takeoverSeconds: 30,
  endingSeconds: { min: 1, default: 10, max: 60 },
} as const;

const sessionConfigBinding = {
  pluginId: VoicePluginIdSchema,
  fixedConfigHash: z.string().regex(/^[a-f0-9]{64}$/),
};
const surfaceIdSchema = VoiceIdSchema;
const endingStatus = SessionStatusViewSchema.extend({ state: z.literal('ending') });
const terminalStatus = SessionStatusViewSchema.extend({
  state: SessionStatusViewSchema.shape.state.extract(['ended', 'failed']),
});

const takeoverToken = VoiceCursorSchema.meta({ id: 'VoiceTakeoverToken', secret: true, writeOnly: true });
export const VoiceStartSessionParamsSchema = z
  .strictObject({
    voiceChatRef: VoiceChatRefSchema,
    startId: z.uuid(),
    surfaceId: surfaceIdSchema,
    takeover: z.strictObject({ token: takeoverToken }).optional(),
  })
  .meta({ id: 'VoiceStartSessionParams' });

/** Server-owned challenge record. The token is looked up against this exact observation. */
export const VoiceTakeoverBindingSchema = z
  .strictObject({
    session: SessionRefSchema,
    statusRevision: VoiceRevisionSchema,
    surfaceId: surfaceIdSchema,
    startId: z.uuid(),
    expiresAt: VoiceDateTimeOutputSchema,
  })
  .meta({ id: 'VoiceTakeoverBinding' });
export type VoiceTakeoverBinding = z.infer<typeof VoiceTakeoverBindingSchema>;

export const VoiceStartSessionResultSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('assigned'), startId: z.uuid(), status: SessionStatusViewSchema }),
    z.strictObject({ kind: z.literal('reserved'), startId: z.uuid(), status: endingStatus }),
  ])
  .meta({ id: 'VoiceStartSessionResult' });
export type VoiceStartSessionResult = z.infer<typeof VoiceStartSessionResultSchema>;

const submittedText = voiceTextSchema(textBytes).refine((text) => text.trim().length > 0, 'Enter nonblank text.');
const inputIdentity = { inputId: z.uuid(), messageId: VoiceIdSchema };
const historyPosition = { historySeq: VoiceGenerationSchema };
export const VoiceSubmitTextParamsSchema = z
  .strictObject({ inputId: inputIdentity.inputId, text: submittedText })
  .meta({ id: 'VoiceSubmitTextParams' });
export const VoiceSubmitTextResultSchema = z
  .strictObject({
    ...inputIdentity,
    ...historyPosition,
    inputStatus: z.enum(['stored', 'applied', 'unknown']),
  })
  .meta({ id: 'VoiceSubmitTextResult' });
export type VoiceSubmitTextResult = z.infer<typeof VoiceSubmitTextResultSchema>;

const checkpointPosition = { throughHistorySeq: VoiceRevisionSchema };
const checkpointContents = {
  formatVersion: VoiceGenerationSchema,
  ...checkpointPosition,
  state: boundedVoiceJson(voiceJsonObjectSchema, stateBytes),
};
const committedCheckpoint = { revision: VoiceGenerationSchema, persistedAt: VoiceDateTimeOutputSchema };
export const VoiceCheckpointSchema = z
  .strictObject({ ...sessionConfigBinding, ...checkpointContents, ...committedCheckpoint })
  .meta({ id: 'VoiceCheckpoint' });
export type VoiceCheckpoint = z.infer<typeof VoiceCheckpointSchema>;

export const VoiceSavePluginStateParamsSchema = z
  .strictObject({ writeId: z.uuid(), expectedRevision: VoiceRevisionSchema, ...checkpointContents })
  .meta({ id: 'VoiceSavePluginStateParams' });
export const VoiceSavePluginStateResultSchema = z
  .strictObject({ writeId: z.uuid(), ...committedCheckpoint, ...checkpointPosition })
  .meta({ id: 'VoiceSavePluginStateResult' });
export type VoiceSavePluginStateResult = z.infer<typeof VoiceSavePluginStateResultSchema>;

const endId = z.uuid();
const endingDeadline = VoiceDateTimeOutputSchema;
const endFields = {
  endId,
  reason: z.enum(['hangup', 'chatSwitch', 'takeover', 'inactivity', 'connectionLost', 'failure']),
};
export const VoiceEndSessionParamsSchema = z.strictObject(endFields).meta({ id: 'VoiceEndSessionParams' });
export const VoiceEndSessionResultSchema = z
  .union([
    z.strictObject({ endId, status: endingStatus, endingDeadline }),
    z.strictObject({ endId, status: terminalStatus }),
  ])
  .meta({ id: 'VoiceEndSessionResult' });
export type VoiceEndSessionResult = z.infer<typeof VoiceEndSessionResultSchema>;

export const VoiceFinishSessionParamsSchema = z
  .strictObject({
    endId,
    finalStateRevision: VoiceRevisionSchema,
    ...checkpointPosition,
    lastEventSeq: VoiceRevisionSchema,
  })
  .meta({ id: 'VoiceFinishSessionParams' });
export const VoiceFinishSessionResultSchema = z
  .strictObject({
    endId,
    outcome: z.enum(['saved', 'timedOut', 'failed']),
    persistedStateRevision: VoiceRevisionSchema,
    persistedHistorySeq: VoiceRevisionSchema,
  })
  .meta({ id: 'VoiceFinishSessionResult' });
export type VoiceFinishSessionResult = z.infer<typeof VoiceFinishSessionResultSchema>;

const startConflictContext = VoiceSessionConflictErrorSchema.shape.context.unwrap();
const startChallenge = startConflictContext.shape.takeover.unwrap().extend({
  token: VoiceCursorSchema.meta({ id: 'VoiceTakeoverChallengeToken', secret: true }),
});
const startConflict = VoiceSessionConflictErrorSchema.extend({
  context: startConflictContext.extend({ takeover: startChallenge.optional() }),
});
const [contextFreeError, historyChanged] = VoiceContextFreeErrorSchema.options;
const startFailure = z.discriminatedUnion('code', [
  contextFreeError.extend({ code: contextFreeError.shape.code.exclude(['SESSION_CONFLICT']) }),
  historyChanged,
  startConflict,
]);
const checkpointFailure = z.discriminatedUnion('code', [
  contextFreeError.extend({ code: contextFreeError.shape.code.exclude(['REVISION_CONFLICT']) }),
  historyChanged,
  VoiceRevisionConflictErrorSchema,
]);

export const VoiceStartSessionCallSchema = voiceCallSchema('startSession', VoiceStartSessionParamsSchema).meta({
  id: 'VoiceStartSessionCall',
});
export const VoiceStartSessionReplySchema = voiceReplySchema(VoiceStartSessionResultSchema, startFailure).meta({
  id: 'VoiceStartSessionReply',
});
export const VoiceSubmitTextCallSchema = voiceCallSchema('submitText', VoiceSubmitTextParamsSchema).meta({
  id: 'VoiceSubmitTextCall',
});
export const VoiceSubmitTextReplySchema = voiceReplySchema(
  VoiceSubmitTextResultSchema,
  VoiceContextFreeErrorSchema,
).meta({
  id: 'VoiceSubmitTextReply',
});
export const VoiceSavePluginStateCallSchema = voiceCallSchema(
  'savePluginState',
  VoiceSavePluginStateParamsSchema,
  stateCallBytes,
).meta({ id: 'VoiceSavePluginStateCall' });
export const VoiceSavePluginStateReplySchema = voiceReplySchema(
  VoiceSavePluginStateResultSchema,
  checkpointFailure,
).meta({ id: 'VoiceSavePluginStateReply' });
export const VoiceEndSessionCallSchema = voiceCallSchema('endSession', VoiceEndSessionParamsSchema).meta({
  id: 'VoiceEndSessionCall',
});
export const VoiceEndSessionReplySchema = voiceReplySchema(
  VoiceEndSessionResultSchema,
  VoiceContextFreeErrorSchema,
).meta({
  id: 'VoiceEndSessionReply',
});
export const VoiceFinishSessionCallSchema = voiceCallSchema('finishSession', VoiceFinishSessionParamsSchema).meta({
  id: 'VoiceFinishSessionCall',
});
export const VoiceFinishSessionReplySchema = voiceReplySchema(
  VoiceFinishSessionResultSchema,
  VoiceContextFreeErrorSchema,
).meta({ id: 'VoiceFinishSessionReply' });

export const VoiceCaptionPresentationSchema = z.strictObject({
  blockOrder: VoiceRevisionSchema,
  fragmentOrder: VoiceRevisionSchema,
});
const transcriptFields = {
  utteranceId: z.uuid(),
  revision: VoiceGenerationSchema,
  text: voiceTextSchema(textBytes, true),
  phase: z.enum(['partial', 'final']),
  presentation: VoiceCaptionPresentationSchema.optional(),
};
export const VoiceCaptionPartialSchema = z.strictObject({
  ...transcriptFields,
  role: z.enum(['user', 'assistant']),
  phase: z.literal('partial'),
  presentation: VoiceCaptionPresentationSchema,
  text: voiceTextSchema(8192),
});
export type VoiceCaptionPartial = z.infer<typeof VoiceCaptionPartialSchema>;
export const VoiceTranscriptUpdateSchema = z
  .discriminatedUnion('role', [
    z.strictObject({ ...transcriptFields, role: z.literal('user'), inputId: inputIdentity.inputId.optional() }),
    z.strictObject({ ...transcriptFields, role: z.literal('assistant') }),
  ])
  .meta({ id: 'VoiceTranscriptUpdate' });
export type VoiceTranscriptUpdate = z.infer<typeof VoiceTranscriptUpdateSchema>;

function liveEvent<Type extends string, Payload extends z.ZodType>(type: Type, payload: Payload) {
  return z.strictObject({
    v: z.literal(VOICE_PROTOCOL_VERSION),
    eventId: z.uuid(),
    session: SessionRefSchema,
    seq: VoiceGenerationSchema,
    type: z.literal(type),
    payload,
  });
}

function fitsControlBudget(message: object): boolean {
  return utf8Length(JSON.stringify(message)) <= VOICE_CONTROL_MAX_BYTES;
}

export const VoiceMicrophoneFinalEventSchema = liveEvent(
  'transcriptUpdated',
  z.strictObject({ ...transcriptFields, role: z.literal('user'), phase: z.literal('final') }),
).refine(fitsControlBudget, 'The live event is too large.');

export const VoiceSessionHeartbeatEventSchema = liveEvent('heartbeat', z.strictObject({})).meta({
  id: 'VoiceSessionHeartbeatEvent',
});
export const VoicePluginSessionEventSchema = z
  .discriminatedUnion('type', [
    liveEvent('pluginReady', z.strictObject(checkpointPosition)),
    liveEvent('pluginFailed', z.strictObject({ error: VoiceContextFreeErrorSchema })),
    liveEvent('transcriptUpdated', VoiceTranscriptUpdateSchema),
    liveEvent('inputApplied', z.strictObject(inputIdentity)),
  ])
  .refine(fitsControlBudget, 'The live event is too large.')
  .meta({ id: 'VoicePluginSessionEvent' });
export type VoicePluginSessionEvent = z.infer<typeof VoicePluginSessionEventSchema>;

export const VoiceHostSessionEventSchema = z
  .discriminatedUnion('type', [
    liveEvent(
      'sessionStatus',
      SessionStatusViewSchema.omit({ session: true }).extend({ error: VoiceContextFreeErrorSchema.optional() }),
    ),
    liveEvent('sessionEnding', z.strictObject({ ...endFields, endingDeadline })),
    liveEvent('textAccepted', z.strictObject({ ...inputIdentity, ...historyPosition, text: submittedText })),
    liveEvent(
      'transcriptStored',
      z.strictObject({
        utteranceId: transcriptFields.utteranceId,
        revision: transcriptFields.revision,
        messageId: inputIdentity.messageId,
        ...historyPosition,
      }),
    ),
  ])
  .refine(fitsControlBudget, 'The live event is too large.')
  .meta({ id: 'VoiceHostSessionEvent' });
export type VoiceHostSessionEvent = z.infer<typeof VoiceHostSessionEventSchema>;

export const VoiceCaptionStreamEventSchema = liveEvent(
  'captionUpdated',
  z.strictObject({
    ...transcriptFields,
    role: z.enum(['user', 'assistant']),
    presentation: VoiceCaptionPresentationSchema,
    stored: z.strictObject({ messageId: inputIdentity.messageId, ...historyPosition }).optional(),
  }),
).meta({ id: 'VoiceCaptionStreamEvent' });
export type VoiceCaptionStreamEvent = z.infer<typeof VoiceCaptionStreamEventSchema>;

/** Internal assembly for the adapter. History and checkpoint bytes use separately bounded transport. */
export const VoiceSessionBootstrapSchema = z
  .strictObject({
    session: SessionRefSchema,
    effectiveConfig: VoicePluginConfigValuesSchema,
    configRevision: VoiceRevisionSchema,
    state: VoiceCheckpointSchema.optional(),
    historyHeadSeq: VoiceRevisionSchema,
    historySnapshot: HistoryPageSchema,
  })
  .superRefine((value, ctx) => {
    const { historySnapshot, state, ...control } = value;
    const { chatRef } = historySnapshot;
    const { voiceChatRef } = value.session;
    if (
      chatRef.type !== 'voice' ||
      chatRef.instanceId !== voiceChatRef.instanceId ||
      chatRef.voiceChatId !== voiceChatRef.voiceChatId
    ) {
      ctx.addIssue({ code: 'custom', path: ['historySnapshot'], message: 'Use history for this voice chat.' });
    }
    if (state && state.throughHistorySeq > value.historyHeadSeq) {
      ctx.addIssue({
        code: 'custom',
        path: ['state', 'throughHistorySeq'],
        message: 'The checkpoint exceeds the history head.',
      });
    }
    const { state: _opaqueState, ...checkpointMetadata } = state ?? {};
    if (!fitsControlBudget({ ...control, ...(state ? { state: checkpointMetadata } : {}) })) {
      ctx.addIssue({ code: 'custom', message: 'The bootstrap control metadata is too large.' });
    }
    if (utf8Length(JSON.stringify(value)) > bootstrapBytes) {
      ctx.addIssue({ code: 'custom', message: 'The combined bootstrap is too large.' });
    }
  })
  .meta({ id: 'VoiceSessionBootstrap' });
export type VoiceSessionBootstrap = z.infer<typeof VoiceSessionBootstrapSchema>;

/** Trusted binding supplied by the owner inside the transaction performing the write. */
const pluginWriteBinding = { session: SessionRefSchema, ...sessionConfigBinding };
export const VoiceSessionWriteGuardRequestSchema = z
  .discriminatedUnion('category', [
    z.strictObject({ category: z.literal('newInput'), session: SessionRefSchema, surfaceId: surfaceIdSchema }),
    z.strictObject({ category: z.literal('newWork'), ...pluginWriteBinding }),
    z.strictObject({ category: z.literal('inputApplied'), ...pluginWriteBinding, inputId: inputIdentity.inputId }),
    z.strictObject({
      category: z.literal('finalTranscript'),
      ...pluginWriteBinding,
      utteranceId: transcriptFields.utteranceId,
    }),
    z.strictObject({ category: z.literal('checkpoint'), ...pluginWriteBinding, writeId: z.uuid() }),
    z.strictObject({ category: z.literal('finish'), ...pluginWriteBinding, endId }),
  ])
  .meta({ id: 'VoiceSessionWriteGuardRequest' });
export type VoiceSessionWriteGuardRequest = z.infer<typeof VoiceSessionWriteGuardRequestSchema>;

export const VoiceSessionWriteGuardResultSchema = z
  .union([
    z.strictObject({
      allowed: z.literal(true),
      category: z.enum(['newInput', 'newWork', 'inputApplied', 'finalTranscript', 'checkpoint']),
      state: z.literal('connected'),
    }),
    z.strictObject({
      allowed: z.literal(true),
      category: z.enum(['finalTranscript', 'checkpoint', 'finish']),
      state: z.literal('ending'),
      endingDeadline,
    }),
    z.strictObject({
      allowed: z.literal(false),
      reason: z.enum(['stale', 'inactive', 'deadlineExpired', 'notAdmitted']),
    }),
  ])
  .meta({ id: 'VoiceSessionWriteGuardResult' });
export type VoiceSessionWriteGuardResult = z.infer<typeof VoiceSessionWriteGuardResultSchema>;

export const VoiceSessionTimingSchema = z
  .discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('starting'),
      startDeadline: VoiceDateTimeOutputSchema,
      leaseUntil: VoiceDateTimeOutputSchema.optional(),
    }),
    z.strictObject({ state: z.literal('connected'), leaseUntil: VoiceDateTimeOutputSchema }),
    z.strictObject({ state: z.literal('ending'), endId, endingDeadline, replacementStartId: z.uuid().optional() }),
    z.strictObject({ state: terminalStatus.shape.state }),
  ])
  .meta({ id: 'VoiceSessionTiming' });
export type VoiceSessionTiming = z.infer<typeof VoiceSessionTimingSchema>;

export const VoiceSessionActivitySchema = z
  .strictObject({
    control: z.strictObject({ lastHeartbeatAt: VoiceDateTimeOutputSchema.optional() }),
    audioHealth: z.discriminatedUnion('state', [
      z.strictObject({ state: z.literal('unknown') }),
      z.strictObject({ state: z.literal('healthy'), lastFrameAt: VoiceDateTimeOutputSchema }),
      z.strictObject({ state: z.literal('missing'), lastFrameAt: VoiceDateTimeOutputSchema.optional() }),
    ]),
    conversation: z.strictObject({
      lastActivityAt: VoiceDateTimeOutputSchema.optional(),
      countdownDeadline: VoiceDateTimeOutputSchema.optional(),
    }),
  })
  .meta({ id: 'VoiceSessionActivity' });
export type VoiceSessionActivity = z.infer<typeof VoiceSessionActivitySchema>;
