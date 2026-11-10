import { z } from 'zod';
import { ComposerChipSchema } from './skills';
import { EnvironmentSchema } from './environments';
import { PiToolContentSchema } from './activities';
import { QueueKindSchema } from './queue';
import { ReviewCommentSchema } from './review';
import { VoiceThreadRefSchema } from './voice-contract-core';
import { WorkRequestIdSchema } from './work-delivery';

const workDeliveryOperation = z.enum(['run', 'status', 'peer', 'confirmation']);
export const WorkDeliveryCapabilitySchema = z
  .discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('ready'),
      version: z.literal(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      operations: z.array(workDeliveryOperation).min(1).max(4),
    }),
    z.strictObject({ state: z.literal('blocked') }),
    z.strictObject({
      state: z.literal('unsupported'),
      reason: z.enum(['notConfigured', 'runtimeUnsupported']),
    }),
  ])
  .meta({ id: 'WorkDeliveryCapability' });
export type WorkDeliveryCapability = z.infer<typeof WorkDeliveryCapabilitySchema>;

export const WorkDeliveryEnvironmentSchema = EnvironmentSchema.extend({
  workDelivery: WorkDeliveryCapabilitySchema.optional(),
}).meta({ id: 'WorkDeliveryEnvironment' });

/** Exact normal composer intake, independent of runtime-generated stream state. */
export const WorkDeliveryIntakeSchema = z
  .strictObject({
    requestId: WorkRequestIdSchema,
    threadRef: VoiceThreadRefSchema,
    text: z.string(),
    images: z.array(PiToolContentSchema.shape.images.unwrap().element.strict()),
    fileRefs: z.array(z.string()),
    chips: z.array(ComposerChipSchema.strict()),
    review: z.strictObject({ comments: z.array(ReviewCommentSchema.strict()).min(1).max(200) }).optional(),
    options: z.strictObject({ delivery: QueueKindSchema }),
  })
  .meta({ id: 'WorkDeliveryIntake' });

export const WorkDeliveryRunSchema = z
  .strictObject({
    runId: z.uuid(),
    intake: WorkDeliveryIntakeSchema,
    presentation: z.strictObject({ a2uiCatalogAvailable: z.boolean() }).optional(),
  })
  .meta({ id: 'WorkDeliveryRun' });
export type WorkDeliveryRun = z.infer<typeof WorkDeliveryRunSchema>;

export const WorkDeliveryStreamEventSchema = z
  .looseObject({ type: z.string() })
  .meta({ id: 'WorkDeliveryStreamEvent' });
