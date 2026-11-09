function persistedValue(value: unknown, key: string): unknown {
  const kind = typeof value;
  if (value !== null && (kind === 'object' || kind === 'function' || kind === 'bigint')) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') value = (toJSON as (key: string) => unknown).call(value, key);
  }
  if (value instanceof Number) return Number(value);
  if (value instanceof String) return String(value);
  if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value);
  return value;
}

function omitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function matches(live: unknown, stored: unknown, check: () => void): boolean {
  check();
  if (live === stored) return true;
  if (stored === null) return typeof live === 'number' && !Number.isFinite(live);
  if (live === null || typeof live !== 'object' || typeof stored !== 'object') return false;

  if (Array.isArray(live)) {
    if (!Array.isArray(stored) || live.length !== stored.length) return false;
    for (let index = 0; index < live.length; index++) {
      const value = persistedValue(live[index], String(index));
      if (!matches(omitted(value) ? null : value, stored[index], check)) return false;
    }
    return true;
  }
  if (Array.isArray(stored)) return false;

  let properties = 0;
  for (const key in live) {
    check();
    if (!Object.hasOwn(live, key)) continue;
    const value = persistedValue((live as Record<string, unknown>)[key], key);
    if (omitted(value)) continue;
    if (!Object.hasOwn(stored, key) || !matches(value, (stored as Record<string, unknown>)[key], check)) return false;
    properties++;
  }
  for (const key in stored) {
    check();
    if (Object.hasOwn(stored, key)) properties--;
  }
  return properties === 0;
}

/** Compare JSONL rows as the SDK persists them, without allocating another serialized prefix. */
export function matchesPersistedHistory(
  live: readonly unknown[],
  stored: readonly unknown[],
  check: () => void,
): boolean {
  return (
    live.length === stored.length &&
    live.every((entry, index) => matches(persistedValue(entry, ''), stored[index], check))
  );
}
