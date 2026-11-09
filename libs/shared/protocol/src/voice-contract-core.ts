import { z } from 'zod';
import { InstanceIdSchema, ThreadRefSchema } from './environments';

export const VOICE_PROTOCOL_VERSION = 1;
export const VOICE_CONTROL_MAX_BYTES = 128 * 1024;
const encoder = new TextEncoder();

export function utf8Length(value: string): number {
  return encoder.encode(value).byteLength;
}

/** Byte budgets and Unicode validity are also exercised by the exported semantic fixtures. */
export function voiceTextSchema(maxBytes: number, allowEmpty = false) {
  return z
    .string()
    .min(allowEmpty ? 0 : 1)
    .max(maxBytes)
    .refine((value) => !/[\uD800-\uDFFF]/u.test(value), 'Use valid Unicode text.')
    .refine((value) => utf8Length(value) <= maxBytes, 'The UTF-8 byte limit was exceeded.');
}

export const VoiceIdSchema = voiceTextSchema(256).meta({ id: 'VoiceId' });
export const VoiceCursorSchema = voiceTextSchema(4096).meta({ id: 'VoiceCursor' });
export const VoiceRevisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const VoiceGenerationSchema = VoiceRevisionSchema.min(1);

function normalizeDateTime(value: string): string {
  const fraction = (value.match(/\.(\d+)/)?.[1] ?? '').replace(/0+$/, '').padEnd(3, '0');
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, `.${fraction}Z`);
}

/** Compare parsed UTC values without discarding precision beyond JavaScript Date's milliseconds. */
export function compareVoiceDateTimes(left: string, right: string): number {
  const milliseconds = Date.parse(left) - Date.parse(right);
  if (milliseconds !== 0) return Math.sign(milliseconds);
  const a = left.match(/\.(\d+)Z$/)?.[1] ?? '';
  const b = right.match(/\.(\d+)Z$/)?.[1] ?? '';
  const digits = Math.max(a.length, b.length);
  const paddedA = a.padEnd(digits, '0');
  const paddedB = b.padEnd(digits, '0');
  return paddedA < paddedB ? -1 : paddedA > paddedB ? 1 : 0;
}

export const VoiceDateTimeInputSchema = z.iso.datetime({ offset: true }).meta({ id: 'VoiceDateTimeInput' });
export const VoiceDateTimeOutputSchema = z.iso.datetime().meta({ id: 'VoiceDateTimeOutput' });
/** Distinct projections keep offset-capable input and UTC output out of the same OpenAPI component. */
export const VoiceDateTimeSchema =
  VoiceDateTimeInputSchema.transform(normalizeDateTime).pipe(VoiceDateTimeOutputSchema);

/** Extend the existing owner reference instead of creating a second routing convention. */
export const VoiceThreadRefSchema = ThreadRefSchema.extend({ threadId: VoiceIdSchema }).meta({ id: 'VoiceThreadRef' });
export const VoiceChatRefSchema = z
  .object({ instanceId: InstanceIdSchema, voiceChatId: z.uuid() })
  .strict()
  .meta({ id: 'VoiceChatRef' });
export type VoiceChatRef = z.infer<typeof VoiceChatRefSchema>;

export const WorkChatRefSchema = VoiceThreadRefSchema.extend({ type: z.literal('work') }).meta({ id: 'WorkChatRef' });
export const SavedVoiceChatRefSchema = VoiceChatRefSchema.extend({ type: z.literal('voice') }).meta({
  id: 'SavedVoiceChatRef',
});
export const ChatRefSchema = z
  .discriminatedUnion('type', [WorkChatRefSchema, SavedVoiceChatRefSchema])
  .meta({ id: 'ChatRef' });
export type ChatRef = z.infer<typeof ChatRefSchema>;

export const SessionRefSchema = z
  .object({ voiceChatRef: VoiceChatRefSchema, sessionId: z.uuid(), generation: VoiceGenerationSchema })
  .strict()
  .meta({ id: 'SessionRef' });
export type SessionRef = z.infer<typeof SessionRefSchema>;
export const SessionStatusViewSchema = z
  .object({
    session: SessionRefSchema,
    state: z.enum(['starting', 'connected', 'ending', 'ended', 'failed']),
    statusRevision: VoiceRevisionSchema,
  })
  .strict()
  .meta({ id: 'SessionStatusView' });
export type SessionStatusView = z.infer<typeof SessionStatusViewSchema>;

/** Public delivery status is not the receiver's internal state or proof of a successful agent run. */
export const DeliveryStatusSchema = z.enum(['queued', 'visible', 'failed', 'unknown']).meta({ id: 'DeliveryStatus' });
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

export const VoiceOperationSchema = z.enum([
  'getChatCapabilities',
  'listInstances',
  'findInstances',
  'findProjects',
  'findChats',
  'listWorkingChats',
  'setCurrentChat',
  'getChatStatus',
  'getChatHistory',
  'searchChatHistory',
  'getStoredToolOutput',
  'listWorkModels',
  'createWorkChat',
  'sendChatMessage',
  'getDeliveryStatus',
  'startSession',
  'submitText',
  'savePluginState',
  'endSession',
  'finishSession',
]);
export type VoiceOperation = z.infer<typeof VoiceOperationSchema>;
export const VoiceRecoverySchema = z.enum(['none', 'retryRead', 'restartHistory', 'refreshSession', 'checkDelivery']);
export const VoiceErrorCodeSchema = z.enum([
  'UNSUPPORTED_VERSION',
  'INVALID_ARGUMENT',
  'ACCESS_DENIED',
  'NOT_FOUND',
  'WRONG_CHAT_TYPE',
  'UNSUPPORTED_OPTION',
  'ID_CONFLICT',
  'INSTANCE_UNAVAILABLE',
  'PLUGIN_UNAVAILABLE',
  'STORAGE_FAILED',
  'SESSION_STALE',
  'SESSION_CONFLICT',
  'REVISION_CONFLICT',
  'STATE_INCOMPATIBLE',
  'INVALID_RANGE',
  'HISTORY_CORRUPT',
  'HISTORY_LIMIT_EXCEEDED',
  'TOOL_OUTPUT_NOT_AVAILABLE',
  'INVALID_CURSOR',
  'CURSOR_EXPIRED',
  'CURSOR_MISMATCH',
  'HISTORY_CHANGED',
]);
export type VoiceErrorCode = z.infer<typeof VoiceErrorCodeSchema>;

export const VoiceFieldErrorSchema = z.object({ path: z.string(), code: z.string(), message: z.string() }).strict();
const errorFields = {
  message: voiceTextSchema(VOICE_CONTROL_MAX_BYTES),
  recovery: VoiceRecoverySchema,
  fieldErrors: z.array(VoiceFieldErrorSchema).optional(),
};
export const VoiceSessionConflictErrorSchema = z
  .object({
    ...errorFields,
    code: z.literal('SESSION_CONFLICT'),
    context: z
      .object({
        kind: z.literal('sessionConflict'),
        current: SessionStatusViewSchema,
        takeover: z.object({ token: VoiceCursorSchema, expiresAt: VoiceDateTimeSchema }).strict().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const VoiceRevisionConflictErrorSchema = z
  .object({
    ...errorFields,
    code: z.literal('REVISION_CONFLICT'),
    context: z
      .object({ kind: z.literal('revisionConflict'), currentRevision: VoiceRevisionSchema })
      .strict()
      .optional(),
  })
  .strict();
const historyChanged = z
  .object({
    ...errorFields,
    code: z.literal('HISTORY_CHANGED'),
    recovery: z.literal('restartHistory'),
  })
  .strict();
const ordinaryError = z
  .object({
    ...errorFields,
    code: VoiceErrorCodeSchema.exclude(['SESSION_CONFLICT', 'REVISION_CONFLICT', 'HISTORY_CHANGED']),
  })
  .strict();

/** HTTP authentication/validation errors still use Problem; this is the inner plugin/domain failure. */
export const VoiceApiErrorSchema = z
  .discriminatedUnion('code', [
    ordinaryError,
    VoiceSessionConflictErrorSchema,
    VoiceRevisionConflictErrorSchema,
    historyChanged,
  ])
  .meta({ id: 'VoiceApiError' });
export type VoiceApiError = z.infer<typeof VoiceApiErrorSchema>;

/** Reads may report common error codes, but never reveal session/revision context or takeover challenges. */
export const VoiceContextFreeErrorSchema = z
  .discriminatedUnion('code', [
    ordinaryError.extend({ code: VoiceErrorCodeSchema.exclude(['HISTORY_CHANGED']) }),
    historyChanged,
  ])
  .meta({ id: 'VoiceContextFreeError' });
export type VoiceContextFreeError = z.infer<typeof VoiceContextFreeErrorSchema>;

export function voiceCallSchema<Op extends VoiceOperation, Params extends z.ZodType>(
  op: Op,
  params: Params,
  maxBytes = VOICE_CONTROL_MAX_BYTES,
) {
  return z
    .object({ v: z.literal(VOICE_PROTOCOL_VERSION), callId: z.uuid(), op: z.literal(op), params })
    .strict()
    .refine((value) => utf8Length(JSON.stringify(value)) <= maxBytes, 'The control message is too large.');
}

export function voiceReplySchema<Result extends z.ZodType, Failure extends z.ZodType>(
  result: Result,
  failure: Failure,
  maxBytes = VOICE_CONTROL_MAX_BYTES,
) {
  return z
    .discriminatedUnion('ok', [
      z.object({ v: z.literal(VOICE_PROTOCOL_VERSION), callId: z.uuid(), ok: z.literal(true), result }).strict(),
      z
        .object({
          v: z.literal(VOICE_PROTOCOL_VERSION),
          callId: z.uuid(),
          ok: z.literal(false),
          error: failure,
        })
        .strict(),
    ])
    .refine((value) => utf8Length(JSON.stringify(value)) <= maxBytes, 'The reply is too large.');
}

export const VoiceContractNameSchema = z.enum(['C-0', 'C-H', 'C-P', 'C-L', 'C-D', 'C-A', 'C-W']);
const contractVersion = z
  .object({
    name: VoiceContractNameSchema,
    version: VoiceGenerationSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const operationVersions = z
  .object({
    op: VoiceOperationSchema,
    versions: z
      .array(VoiceGenerationSchema)
      .min(1)
      .refine((values) => new Set(values).size === values.length, 'Versions must be unique.'),
  })
  .strict();

/** Evidence must come from the authenticated owner. Parsing this DTO never grants permission. */
export const VoiceCapabilitiesSchema = z
  .object({
    ownerInstanceId: InstanceIdSchema,
    contracts: z
      .array(contractVersion)
      .min(1)
      .refine(
        (values) => new Set(values.map((value) => `${value.name}:${value.version}`)).size === values.length,
        'Contract versions must be unique.',
      ),
    operations: z
      .array(operationVersions)
      .refine(
        (values) => new Set(values.map((value) => value.op)).size === values.length,
        'Operations must be unique.',
      ),
    historySources: z
      .array(z.enum(['work', 'voice']))
      .max(2)
      .refine((values) => new Set(values).size === values.length, 'History sources must be unique.'),
  })
  .strict()
  .meta({ id: 'VoiceCapabilities' });
export type VoiceCapabilities = z.infer<typeof VoiceCapabilitiesSchema>;
export const GetChatCapabilitiesCallSchema = voiceCallSchema('getChatCapabilities', z.object({}).strict()).meta({
  id: 'GetChatCapabilitiesCall',
});
export const GetChatCapabilitiesReplySchema = voiceReplySchema(
  VoiceCapabilitiesSchema,
  VoiceContextFreeErrorSchema,
).meta({
  id: 'GetChatCapabilitiesReply',
});
