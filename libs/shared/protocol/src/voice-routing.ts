import { z } from 'zod';
import { CHAT_HISTORY_LIMITS, SearchHistoryParamsSchema } from './chat-history';
import { EnvironmentSchema, InstanceIdSchema, ProjectRefSchema } from './environments';
import { ModelInfoSchema, ModelRefSchema, ThinkingLevelSchema } from './session';
import { CreateThreadSchema, LastRunStatusSchema, ThreadStateSchema } from './threads';
import {
  ChatRefSchema,
  compareVoiceDateTimes,
  SavedVoiceChatRefSchema,
  SessionStatusViewSchema,
  VOICE_CONTROL_MAX_BYTES,
  VoiceChatRefSchema,
  VoiceContextFreeErrorSchema,
  VoiceCursorSchema,
  VoiceDateTimeOutputSchema,
  VoiceIdSchema,
  VoiceRevisionSchema,
  VoiceThreadRefSchema,
  WorkChatRefSchema,
  voiceCallSchema,
  voiceReplySchema,
  voiceTextSchema,
} from './voice-contract-core';
import { VOICE_JSON_MAX_DEPTH } from './voice-json';
import { WORK_DELIVERY_LIMITS, WorkRequestIdSchema } from './work-delivery';

export const VOICE_ROUTING_LIMITS = {
  pageItems: CHAT_HISTORY_LIMITS.pageItems,
  queryCodePoints: CHAT_HISTORY_LIMITS.queryCodePoints,
  cursorBytes: CHAT_HISTORY_LIMITS.cursorBytes,
  controlBytes: VOICE_CONTROL_MAX_BYTES,
  jsonMaxDepth: VOICE_JSON_MAX_DEPTH,
  inactiveAfterDays: 7,
} as const;

const cursor = VoiceCursorSchema.optional();
const query = SearchHistoryParamsSchema.shape.query;
const instanceId = InstanceIdSchema.optional();
const displayText = voiceTextSchema(VOICE_CONTROL_MAX_BYTES);
const projectRef = ProjectRefSchema.extend({ cwd: displayText }).meta({ id: 'VoiceRoutingProjectRef' });

export const ListInstancesParamsSchema = z.strictObject({ cursor }).meta({ id: 'ListInstancesParams' });
export const FindInstancesParamsSchema = z.strictObject({ query, cursor }).meta({ id: 'FindInstancesParams' });
export const FindProjectsParamsSchema = z
  .strictObject({ instanceId, query: query.optional(), cursor })
  .meta({ id: 'FindProjectsParams' });
export const FindChatsParamsSchema = z
  .strictObject({
    query: query.optional(),
    instanceId,
    projectRef: projectRef.optional(),
    type: z.enum(['work', 'voice']).optional(),
    scope: z.enum(['project', 'allProjects']).default('project'),
    cursor,
  })
  .refine(
    ({ projectRef, scope, instanceId }) =>
      !projectRef || (scope === 'project' && (instanceId === undefined || instanceId === projectRef.instanceId)),
    { path: ['projectRef'], message: 'A project reference requires project scope and the same instance.' },
  )
  .meta({ id: 'FindChatsParams' });

export const ListWorkingChatsParamsSchema = z
  .strictObject({
    filter: z.enum(['visible', 'inactive', 'all']),
    sourceVoiceChatRef: VoiceChatRefSchema.optional(),
    cursor,
  })
  .meta({ id: 'ListWorkingChatsParams' });
export const SetCurrentChatParamsSchema = z
  .strictObject({ threadRef: VoiceThreadRefSchema })
  .meta({ id: 'SetCurrentChatParams' });
export const GetChatStatusParamsSchema = z.strictObject({ chatRef: ChatRefSchema }).meta({ id: 'GetChatStatusParams' });
export const ListWorkModelsParamsSchema = z
  .strictObject({ projectRef, query: query.optional() })
  .meta({ id: 'ListWorkModelsParams' });

const workModel = ModelRefSchema.pick({ provider: true, id: true })
  .strict()
  .extend({ provider: VoiceIdSchema, id: VoiceIdSchema })
  .meta({ id: 'VoiceWorkModelRef' });
export const CreateWorkChatParamsSchema = z
  .strictObject({
    projectRef,
    title: z
      .string()
      .pipe(
        CreateThreadSchema.shape.title
          .unwrap()
          .refine((title) => displayText.safeParse(title).success, 'Use valid Unicode text.'),
      )
      .optional(),
    model: workModel.optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    requestId: WorkRequestIdSchema,
  })
  .meta({ id: 'CreateWorkChatParams' });

export const VoiceWorkChatStatusSchema = z
  .strictObject({
    type: z.literal('work'),
    activity: ThreadStateSchema.shape.activity,
    runActive: z.boolean(),
    queuedCount: VoiceRevisionSchema,
    lastRun: LastRunStatusSchema.optional(),
  })
  .refine(({ activity, runActive }) => activity === 'waiting' || runActive === (activity === 'running'))
  .meta({ id: 'VoiceWorkChatStatus' });

export const VoiceSavedChatStatusSchema = z
  .strictObject({ type: z.literal('voice'), state: SessionStatusViewSchema.shape.state.or(z.literal('inactive')) })
  .meta({ id: 'VoiceSavedChatStatus' });
export type VoiceSavedChatStatus = z.infer<typeof VoiceSavedChatStatusSchema>;

const workStatusResult = { chatRef: WorkChatRefSchema, status: VoiceWorkChatStatusSchema };
const voiceStatusResult = { chatRef: SavedVoiceChatRefSchema, status: VoiceSavedChatStatusSchema };
export const GetChatStatusResultSchema = z
  .union([z.strictObject(workStatusResult), z.strictObject(voiceStatusResult)])
  .meta({ id: 'GetChatStatusResult' });

const instanceName = displayText
  .max(80)
  .refine((name) => {
    const registeredName = EnvironmentSchema.shape.name.safeParse(name);
    return registeredName.success && registeredName.data === name;
  })
  .meta({ id: 'VoiceRoutingInstanceName' });
const chatPresentation = {
  projectRef,
  instanceName,
  projectName: displayText,
  title: displayText,
  summary: displayText.optional(),
};
const workChatHit = z
  .strictObject({ ...workStatusResult, ...chatPresentation })
  .refine(({ chatRef, projectRef }) => chatRef.instanceId === projectRef.instanceId)
  .meta({ id: 'VoiceWorkChatHit' });
const savedChatHit = z
  .strictObject({ ...voiceStatusResult, ...chatPresentation })
  .refine(({ chatRef, projectRef }) => chatRef.instanceId === projectRef.instanceId)
  .meta({ id: 'VoiceSavedChatHit' });

const assignmentFields = { chat: workChatHit, isCurrent: z.boolean() };
const lastAction = z.strictObject({ kind: z.enum(['select', 'read', 'handoff']), at: VoiceDateTimeOutputSchema });
const lastHandoff = z.strictObject({
  requestId: WorkRequestIdSchema,
  text: voiceTextSchema(WORK_DELIVERY_LIMITS.textBytes).refine((text) => text.trim().length > 0),
  at: VoiceDateTimeOutputSchema,
});
export const VoiceWorkAssignmentSchema = z
  .discriminatedUnion('use', [
    z.strictObject({
      ...assignmentFields,
      use: z.literal('selected'),
      lastSuccessfulAction: lastAction.extend({ kind: z.literal('select') }),
    }),
    z.strictObject({
      ...assignmentFields,
      use: z.literal('read'),
      lastSuccessfulAction: lastAction.extend({ kind: lastAction.shape.kind.exclude(['handoff']) }),
    }),
    z.strictObject({ ...assignmentFields, use: z.literal('delegated'), lastSuccessfulAction: lastAction, lastHandoff }),
  ])
  .refine((item) => {
    if (item.use !== 'delegated') return true;
    const timeOrder = compareVoiceDateTimes(item.lastSuccessfulAction.at, item.lastHandoff.at);
    return item.lastSuccessfulAction.kind === 'handoff' ? timeOrder === 0 : timeOrder >= 0;
  })
  .meta({ id: 'VoiceWorkAssignment' });
export type VoiceWorkAssignment = z.infer<typeof VoiceWorkAssignmentSchema>;

function catalogPage<Item extends z.ZodType>(item: Item) {
  return z
    .strictObject({ items: z.array(item).max(VOICE_ROUTING_LIMITS.pageItems), nextCursor: cursor })
    .refine(({ items, nextCursor }) => items.length > 0 || nextCursor === undefined, 'An empty page has no cursor.');
}

const voiceInstance = EnvironmentSchema.pick({ instanceId: true, name: true })
  .strict()
  .extend({ name: instanceName })
  .meta({ id: 'VoiceRoutingInstance' });
const voiceProject = z
  .strictObject({ projectRef, instanceName, name: displayText })
  .meta({ id: 'VoiceRoutingProject' });
export const VoiceInstancesPageSchema = catalogPage(voiceInstance).meta({ id: 'VoiceInstancesPage' });
export const VoiceProjectsPageSchema = catalogPage(voiceProject).meta({ id: 'VoiceProjectsPage' });
export const VoiceChatsPageSchema = catalogPage(z.union([workChatHit, savedChatHit])).meta({ id: 'VoiceChatsPage' });
export const VoiceAssignmentsPageSchema = catalogPage(VoiceWorkAssignmentSchema).meta({ id: 'VoiceAssignmentsPage' });

const workModelChoice = z.strictObject({
  model: workModel,
  name: displayText,
  thinkingLevels: ModelInfoSchema.shape.levels,
});
export const ListWorkModelsResultSchema = z
  .strictObject({ projectRef, models: z.array(workModelChoice) })
  .meta({ id: 'ListWorkModelsResult' });
export const SetCurrentChatResultSchema = z
  .strictObject({ threadRef: VoiceThreadRefSchema })
  .meta({ id: 'SetCurrentChatResult' });
export const CreateWorkChatResultSchema = z
  .strictObject({ threadRef: VoiceThreadRefSchema })
  .meta({ id: 'CreateWorkChatResult' });

export const ListInstancesCallSchema = voiceCallSchema('listInstances', ListInstancesParamsSchema).meta({
  id: 'ListInstancesCall',
});
export const FindInstancesCallSchema = voiceCallSchema('findInstances', FindInstancesParamsSchema).meta({
  id: 'FindInstancesCall',
});
export const FindProjectsCallSchema = voiceCallSchema('findProjects', FindProjectsParamsSchema).meta({
  id: 'FindProjectsCall',
});
export const FindChatsCallSchema = voiceCallSchema('findChats', FindChatsParamsSchema).meta({ id: 'FindChatsCall' });
export const ListWorkingChatsCallSchema = voiceCallSchema('listWorkingChats', ListWorkingChatsParamsSchema).meta({
  id: 'ListWorkingChatsCall',
});
export const SetCurrentChatCallSchema = voiceCallSchema('setCurrentChat', SetCurrentChatParamsSchema).meta({
  id: 'SetCurrentChatCall',
});
export const GetChatStatusCallSchema = voiceCallSchema('getChatStatus', GetChatStatusParamsSchema).meta({
  id: 'GetChatStatusCall',
});
export const ListWorkModelsCallSchema = voiceCallSchema('listWorkModels', ListWorkModelsParamsSchema).meta({
  id: 'ListWorkModelsCall',
});
export const CreateWorkChatCallSchema = voiceCallSchema('createWorkChat', CreateWorkChatParamsSchema).meta({
  id: 'CreateWorkChatCall',
});

export const ListInstancesReplySchema = voiceReplySchema(VoiceInstancesPageSchema, VoiceContextFreeErrorSchema).meta({
  id: 'ListInstancesReply',
});
export const FindInstancesReplySchema = voiceReplySchema(VoiceInstancesPageSchema, VoiceContextFreeErrorSchema).meta({
  id: 'FindInstancesReply',
});
export const FindProjectsReplySchema = voiceReplySchema(VoiceProjectsPageSchema, VoiceContextFreeErrorSchema).meta({
  id: 'FindProjectsReply',
});
export const FindChatsReplySchema = voiceReplySchema(VoiceChatsPageSchema, VoiceContextFreeErrorSchema).meta({
  id: 'FindChatsReply',
});
export const ListWorkingChatsReplySchema = voiceReplySchema(
  VoiceAssignmentsPageSchema,
  VoiceContextFreeErrorSchema,
).meta({ id: 'ListWorkingChatsReply' });
export const SetCurrentChatReplySchema = voiceReplySchema(SetCurrentChatResultSchema, VoiceContextFreeErrorSchema).meta(
  { id: 'SetCurrentChatReply' },
);
export const GetChatStatusReplySchema = voiceReplySchema(GetChatStatusResultSchema, VoiceContextFreeErrorSchema).meta({
  id: 'GetChatStatusReply',
});
export const ListWorkModelsReplySchema = voiceReplySchema(ListWorkModelsResultSchema, VoiceContextFreeErrorSchema).meta(
  { id: 'ListWorkModelsReply' },
);
export const CreateWorkChatReplySchema = voiceReplySchema(CreateWorkChatResultSchema, VoiceContextFreeErrorSchema).meta(
  { id: 'CreateWorkChatReply' },
);

/** Native navigation input. The host authorizes the owner and thread against the actual originating surface. */
export const OpenWorkbenchRequestSchema = VoiceThreadRefSchema.meta({ id: 'OpenWorkbenchRequest' });
export type OpenWorkbenchRequest = z.infer<typeof OpenWorkbenchRequestSchema>;

/** Bound by the authenticated host and kept outside model-controlled calls and navigation inputs. */
export interface VoiceShellContext {
  readonly principalId: string;
  readonly surfaceId: string;
  readonly workbenchOwnerId: string;
}
