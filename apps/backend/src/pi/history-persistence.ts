function matches(captured: unknown, stored: unknown, check: () => void): boolean {
  check();
  if (captured === stored) return true;
  if (captured === null || typeof captured !== 'object' || stored === null || typeof stored !== 'object') return false;
  if (Array.isArray(captured)) {
    if (!Array.isArray(stored) || captured.length !== stored.length) return false;
    for (let index = 0; index < captured.length; index++) {
      if (!matches(captured[index], stored[index], check)) return false;
    }
    return true;
  }
  if (Array.isArray(stored)) return false;

  let properties = 0;
  for (const key in captured) {
    check();
    if (!Object.hasOwn(captured, key)) continue;
    const expected = Object.getOwnPropertyDescriptor(captured, key);
    const persisted = Object.getOwnPropertyDescriptor(stored, key);
    if (
      !expected ||
      !('value' in expected) ||
      !persisted ||
      !('value' in persisted) ||
      !matches(expected.value, persisted.value, check)
    )
      return false;
    properties++;
  }
  for (const key in stored) {
    check();
    if (Object.hasOwn(stored, key)) properties--;
  }
  return properties === 0;
}

/** Both inputs are owned data: the frozen transfer capture and rows read from JSONL. */
export function matchesPersistedHistory(
  captured: readonly unknown[],
  stored: readonly unknown[],
  check: () => void,
): boolean {
  return captured.length === stored.length && captured.every((entry, index) => matches(entry, stored[index], check));
}
