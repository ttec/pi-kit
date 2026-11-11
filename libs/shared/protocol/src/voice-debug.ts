import { z } from 'zod';
import { VoiceChatRefSchema, VoiceIdSchema, VoiceThreadRefSchema, voiceTextSchema } from './voice-contract-core';

export const VOICE_DEBUG_FLAG = '--voice-debug';
export const VOICE_DEBUG_HEADER = 'x-pi-kit-voice-debug';
export const VOICE_DEBUG_ROUTES = {
  start: '/api/voice-live/start',
  history: '/api/voice-live/debug-history',
} as const;
export type VoiceDebugRoute = (typeof VOICE_DEBUG_ROUTES)[keyof typeof VOICE_DEBUG_ROUTES];

export function voiceDebugGrantPayload(run: string, issuedAt: string, route: VoiceDebugRoute): string {
  return `pi-kit:voice-debug:v1\n${run}\n${issuedAt}\n${route}`;
}

const name = voiceTextSchema(256);
const detail = voiceTextSchema(4096);
const key = z.uuid();
const jsonPayload = { json: detail.optional(), omitted: z.enum(['invalidJson', 'tooLarge']).optional() };
const toolPayload = {
  call: z.number().int().min(1).max(4096),
  tool: name,
  ...jsonPayload,
};
const target = { targetRef: VoiceThreadRefSchema.optional(), targetName: name.optional() };
const args = z.strictObject({
  text: detail.optional(),
  evidence: detail.optional(),
  thread: name.optional(),
  project: name.optional(),
  targetRef: VoiceThreadRefSchema.optional(),
  targetUnresolved: z.literal(true).optional(),
  title: name.optional(),
  reference: name.optional(),
  branch: name.optional(),
  answer: detail.optional(),
  choice: z.number().int().min(1).max(12).optional(),
  clarificationId: key.optional(),
  pendingId: key.optional(),
  questionId: key.optional(),
  placement: z.enum(['local', 'worktree']).optional(),
  activation: z.enum(['activate', 'ask']).optional(),
  disposition: z.enum(['keep', 'remove']).optional(),
  strategy: z.enum(['merge', 'rebase']).optional(),
  activate: z.boolean().optional(),
});

export const VoiceDebugPluginStepSchema = z.discriminatedUnion('stage', [
  z.strictObject({ stage: z.literal('modelCall'), ...toolPayload }),
  z.strictObject({ stage: z.literal('functionResult'), ...toolPayload }),
  z.strictObject({
    stage: z.literal('selection'),
    decision: z.enum(['emitted', 'declined']),
    tool: name.optional(),
    modelStage: z.enum(['entry', 'native', 'target']).optional(),
  }),
  z.strictObject({ stage: z.literal('target'), status: z.enum(['verified', 'unresolved', 'declined']), ...target }),
  z.strictObject({
    stage: z.literal('noDispatch'),
    reason: z.enum([
      'selectorDeclined',
      'selectorUnavailable',
      'noOpenQuestion',
      'staleConfirmation',
      'callSuperseded',
      'finalIneligible',
      'transportUnavailable',
      'invalidArguments',
      'invalidArgumentShape',
      'confirmationMismatch',
      'clarificationMismatch',
      'unboundContinuation',
      'targetModeMismatch',
      'targetPhraseNotInInput',
      'targetOverlapsMessage',
      'targetReferenceMismatch',
      'evidenceNotInInput',
      'messageNotInInput',
      'evidenceOverlapsMessage',
    ]),
  }),
]);
export type VoiceDebugPluginStep = z.infer<typeof VoiceDebugPluginStepSchema>;
export const VoiceDebugStepSchema = z.discriminatedUnion('stage', [
  ...VoiceDebugPluginStepSchema.options,
  z.strictObject({ stage: z.literal('dispatch'), action: name, args, targetName: name.optional() }),
  z.strictObject({
    stage: z.literal('reply'),
    status: name,
    reason: name.optional(),
    result: detail.optional(),
    ...jsonPayload,
    ...target,
    stages: z
      .strictObject({
        creation: z.literal('done'),
        placement: z.enum(['pending', 'ready']).optional(),
        activation: z.enum(['done', 'pending', 'conflict', 'unavailable']).optional(),
        delivery: z.enum(['queued', 'delivered', 'unavailable', 'unknown']).optional(),
      })
      .optional(),
  }),
]);
export type VoiceDebugStep = z.infer<typeof VoiceDebugStepSchema>;
export const VoiceDebugEntrySchema = z.strictObject({
  sessionId: key,
  turnId: key,
  source: z.enum(['microphone', 'typed']),
  messageId: VoiceIdSchema.optional(),
  steps: z.array(VoiceDebugStepSchema).max(12),
});
export type VoiceDebugEntry = z.infer<typeof VoiceDebugEntrySchema>;
export const VoiceDebugHistoryRequestSchema = z
  .strictObject({
    handle: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .meta({ secret: true }),
    voiceChatRef: VoiceChatRefSchema,
    keepSurface: z.literal(true).optional(),
  })
  .meta({ id: 'VoiceDebugHistoryRequest' });
export const VoiceDebugHistorySchema = z
  .strictObject({ entries: z.array(VoiceDebugEntrySchema).max(64) })
  .meta({ id: 'VoiceDebugHistory' });
