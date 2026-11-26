import { createHash } from 'node:crypto';
import { WorkDeliveryIntakeSchema, VoiceThreadRefSchema, type WorkIntakeEnvelope } from '@pi-kit/protocol';
import { z } from 'zod';
import { canonicalVoiceJson } from './voice-conversation-records';

export class WorkDeliveryRejected extends Error {
  constructor(
    readonly code:
      | 'ID_CONFLICT'
      | 'NOT_FOUND'
      | 'REGISTER_UNAVAILABLE'
      | 'UNSAFE_ATTEMPT'
      | 'SHUTTING_DOWN'
      | 'CONTINUATION_CANCELLED',
  ) {
    super(code);
  }
}
export interface ReceiverScope {
  readonly actor: string;
  readonly requestId: string;
  readonly threadRef: WorkIntakeEnvelope['threadRef'];
}
export type WorkGuard<S> = (scope: Readonly<S>) => true | Promise<true>;
export async function assertWorkGuard<S>(guard: WorkGuard<S>, scope: S): Promise<void> {
  if ((await guard(structuredClone(scope))) !== true) throw new WorkDeliveryRejected('REGISTER_UNAVAILABLE');
}
export const workOriginalSchema = z.strictObject({
  callerId: z.string().min(1),
  selectedTarget: z.union([z.literal('current'), VoiceThreadRefSchema]),
});
export type WorkOriginal = z.infer<typeof workOriginalSchema>;
const workIntakeSchema = WorkDeliveryIntakeSchema;

/** Reject non-JSON host values instead of silently discarding fields during canonical encoding. */
export function workJson(value: unknown): string {
  const ancestors = new Set<object>();
  const visit = (entry: unknown, depth: number): void => {
    if (depth > 64) throw new Error('Work input exceeds JSON nesting depth.');
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return;
    if (typeof entry === 'number' && Number.isFinite(entry)) return;
    if (typeof entry !== 'object' || ancestors.has(entry)) throw new Error('Work input must be JSON.');
    if (
      !Array.isArray(entry) &&
      Object.getPrototypeOf(entry) !== Object.prototype &&
      Object.getPrototypeOf(entry) !== null
    )
      throw new Error('Work input must be plain JSON.');
    if (Object.getOwnPropertySymbols(entry).length) throw new Error('Work input must be JSON.');
    if (
      Array.isArray(entry) &&
      (Object.keys(entry).length !== entry.length ||
        Object.keys(entry).some((key) => !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= entry.length))
    )
      throw new Error('Work arrays must be dense JSON arrays.');
    ancestors.add(entry);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(entry))) {
      if (Array.isArray(entry) && key === 'length') continue;
      if (!descriptor.enumerable || !('value' in descriptor)) throw new Error('Work input must contain JSON values.');
      visit(descriptor.value, depth + 1);
    }
    ancestors.delete(entry);
  };
  visit(value, 0);
  return canonicalVoiceJson(value);
}

export function parseWorkIntake(input: unknown): WorkIntakeEnvelope {
  workJson(input);
  return workIntakeSchema.parse(input);
}
export const workHash = (canonical: string): string => createHash('sha256').update(canonical).digest('hex');
