import type { z } from 'zod';
import { InstanceIdSchema } from './environments';
import { OpenWorkbenchRequestSchema } from './voice-routing';

/** Nonsecret bootstrap for a desktop-managed work document. Only the native host assigns it. */
export const NativeWorkbenchBootstrapSchema = OpenWorkbenchRequestSchema.extend({ entryId: InstanceIdSchema }).meta({
  id: 'NativeWorkbenchBootstrap',
});
export type NativeWorkbenchBootstrap = z.infer<typeof NativeWorkbenchBootstrapSchema>;
