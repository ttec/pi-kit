import { z } from 'zod';
import { StoredDeviceGrantSchema } from './environments';

/** Private gateway-to-backend assertion; public ingress and egress strip this header. */
export const DEVICE_CONTEXT_HEADER = 'x-pi-peer-device-context';
export const DEVICE_CONTEXT_DOMAIN = 'pi-kit:authenticated-device-context:v1';
export const DEVICE_CONTEXT_MAX_AGE_MS = 30000;
export const AuthenticatedDeviceContextSchema = z
  .object({
    v: z.literal(1),
    deviceId: StoredDeviceGrantSchema.shape.id,
    grantHash: StoredDeviceGrantSchema.shape.cookieHash,
    gatewayEpoch: z.uuid(),
    method: z.string().regex(/^[A-Z]{1,10}$/),
    targetDigest: z.string().regex(/^[a-f0-9]{64}$/),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict()
  .refine((value) => value.expiresAt > value.issuedAt && value.expiresAt - value.issuedAt <= DEVICE_CONTEXT_MAX_AGE_MS);
export type AuthenticatedDeviceContext = z.infer<typeof AuthenticatedDeviceContextSchema>;
