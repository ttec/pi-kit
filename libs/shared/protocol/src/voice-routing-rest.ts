import { z } from 'zod';
import { SessionRefSchema, VoiceChatRefSchema } from './voice-contract-core';
import { VoiceSurfaceOpenedSchema } from './voice-live-rest';
import {
  CreateWorkChatParamsSchema,
  FindChatsCallSchema,
  FindChatsReplySchema,
  FindProjectsCallSchema,
  FindProjectsReplySchema,
  GetChatStatusCallSchema,
  GetChatStatusReplySchema,
  ListInstancesCallSchema,
  ListInstancesReplySchema,
  ListWorkingChatsCallSchema,
  ListWorkingChatsReplySchema,
  ListWorkModelsCallSchema,
  ListWorkModelsReplySchema,
  SetCurrentChatCallSchema,
} from './voice-routing';

export const VoiceRoutingPeerCallSchema = z
  .discriminatedUnion('op', [
    FindProjectsCallSchema,
    FindChatsCallSchema,
    GetChatStatusCallSchema,
    ListWorkModelsCallSchema,
  ])
  .meta({ id: 'VoiceRoutingPeerCall' });

export const VoiceRoutingPeerReplySchema = z
  .union([FindProjectsReplySchema, FindChatsReplySchema, GetChatStatusReplySchema, ListWorkModelsReplySchema])
  .meta({ id: 'VoiceRoutingPeerReply' });

export const VoiceRoutingReadSchema = z
  .strictObject({
    source: VoiceChatRefSchema,
    call: z.discriminatedUnion('op', [ListInstancesCallSchema, FindChatsCallSchema, ListWorkingChatsCallSchema]),
  })
  .meta({ id: 'VoiceRoutingRead' });

export const VoiceRoutingReadReplySchema = z
  .union([ListInstancesReplySchema, FindChatsReplySchema, ListWorkingChatsReplySchema])
  .meta({ id: 'VoiceRoutingReadReply' });

/** The local owner adapter resolves an omitted project before constructing the C-W call. */
export const VoiceRoutingCreateSchema = z
  .strictObject({
    source: VoiceChatRefSchema,
    callId: z.uuid(),
    params: CreateWorkChatParamsSchema.partial({ projectRef: true }),
  })
  .meta({ id: 'VoiceRoutingCreate' });

export const VoiceRoutingSelectSchema = z
  .strictObject({
    handle: VoiceSurfaceOpenedSchema.shape.handle,
    session: SessionRefSchema,
    call: SetCurrentChatCallSchema,
  })
  .meta({ id: 'VoiceRoutingSelect' });
