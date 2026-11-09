import { types } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import type { PiSessionEntry } from '@pi-kit/pi-adapter';
import type { HistoryBudget } from './history-budget';
import { HistoryError } from './history-errors';

export const HISTORY_JOB_TRANSFER_BYTES = 128 * 1024 * 1024;
const captureWorkspace = 2 * HISTORY_JOB_TRANSFER_BYTES;
const prepared = new WeakMap<object, { minimum: number; workspace: number }>();

/** Capture measured slots before V8 encoding. SDK-only callable properties are not stored JSON data. */
function captureTransfer(value: unknown, maximum: number, budget: HistoryBudget) {
  const captured = new WeakMap<object, unknown>();
  let available = maximum;
  let workspace = captureWorkspace;
  function charge(minimum: number, upper: number): void {
    available -= minimum;
    workspace -= upper;
    if (available < 0 || workspace < 0) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
  }
  function ownValue(item: object, key: string): unknown {
    const property = Object.getOwnPropertyDescriptor(item, key);
    if (property && !('value' in property)) throw new HistoryError('HISTORY_CORRUPT');
    return property?.value as unknown;
  }
  function hasOwnSerializationData(item: object): boolean {
    if (types.isProxy(item)) throw new HistoryError('HISTORY_CORRUPT');
    const hook = Object.getOwnPropertyDescriptor(item, 'toJSON');
    if (hook && (!('value' in hook) || typeof hook.value === 'function')) throw new HistoryError('HISTORY_CORRUPT');
    return hook !== undefined;
  }
  function visit(item: unknown): unknown {
    budget.check();
    if (typeof item === 'string') {
      charge(item.length + 1, 2 * item.length + 16);
      return item;
    }
    charge(1, 16);
    if (typeof item === 'function') {
      hasOwnSerializationData(item);
      return undefined;
    }
    if (typeof item === 'symbol') return undefined;
    if (typeof item === 'bigint') throw new HistoryError('HISTORY_CORRUPT');
    if (typeof item === 'number' && !Number.isFinite(item)) return null;
    if (typeof item !== 'object' || item === null) return item;
    if (captured.has(item)) return captured.get(item);
    const ownSerializationData = hasOwnSerializationData(item);
    const existing = prepared.get(item);
    if (existing) {
      charge(existing.minimum, existing.workspace);
      captured.set(item, item);
      return item;
    }
    const prototype: unknown = Object.getPrototypeOf(item);
    const isDate = types.isDate(item);
    if (isDate) {
      if (prototype !== Date.prototype) throw new HistoryError('HISTORY_CORRUPT');
      // Own noncallable data shadows the inherited Date serializer and leaves an ordinary JSON record.
      if (!ownSerializationData) {
        return Number.isFinite(Date.prototype.getTime.call(item)) ? visit(Date.prototype.toISOString.call(item)) : null;
      }
    }
    if (Array.isArray(item)) {
      if (prototype !== Array.prototype) throw new HistoryError('HISTORY_CORRUPT');
      charge(0, 8 * item.length + 48);
      const result = new Array<unknown>(item.length);
      captured.set(item, result);
      for (let index = 0; index < item.length; index++) {
        budget.check();
        result[index] = visit(ownValue(item, String(index))) ?? null;
      }
      return Object.freeze(result);
    }
    if (!isDate && prototype !== null && prototype !== Object.prototype) throw new HistoryError('HISTORY_CORRUPT');
    charge(0, 48);
    const result = Object.create(null) as Record<string, unknown>;
    captured.set(item, result);
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      const value = visit(ownValue(item, key));
      if (value === undefined) continue;
      charge(0, 32);
      visit(key);
      result[key] = value;
    }
    return Object.freeze(result);
  }
  const data = visit(value);
  return { data, minimum: maximum - available, workspace: captureWorkspace - workspace };
}

/** Freeze the exact selected rows used for projection, disk proof and subsequent stored-output processing. */
export function captureHistoryEntries(
  entries: readonly PiSessionEntry[],
  budget: HistoryBudget,
): readonly PiSessionEntry[] {
  try {
    const { data, minimum, workspace } = captureTransfer(entries, HISTORY_JOB_TRANSFER_BYTES, budget);
    const captured = data as readonly PiSessionEntry[];
    prepared.set(captured, { minimum, workspace });
    return captured;
  } catch (error) {
    if (error instanceof HistoryError) throw error;
    throw new HistoryError(error instanceof RangeError ? 'HISTORY_LIMIT_EXCEEDED' : 'HISTORY_CORRUPT');
  }
}

export function encodeHistoryTransfer(value: unknown, maximum: number, budget: HistoryBudget): ArrayBuffer {
  try {
    const encoded = serialize(captureTransfer(value, maximum, budget).data);
    if (encoded.byteLength > maximum) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
    budget.check();
    const transfer = Uint8Array.from(encoded).buffer;
    budget.check();
    return transfer;
  } catch (error) {
    if (error instanceof HistoryError) throw error;
    throw new HistoryError(error instanceof RangeError ? 'HISTORY_LIMIT_EXCEEDED' : 'HISTORY_CORRUPT');
  }
}

export function decodeHistoryTransfer(data: ArrayBuffer, budget: HistoryBudget): unknown {
  budget.check();
  if (data.byteLength > HISTORY_JOB_TRANSFER_BYTES) throw new HistoryError('HISTORY_LIMIT_EXCEEDED');
  const result: unknown = deserialize(Buffer.from(data));
  budget.check();
  return result;
}
