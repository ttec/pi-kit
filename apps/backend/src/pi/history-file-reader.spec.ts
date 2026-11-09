import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readHistoryFile } from './history-file-reader';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pk-history-worker-'));
  const path = join(root, 'session.jsonl');
  const entries = [
    { type: 'session', version: 3, id: 'fixture' },
    {
      type: 'message',
      id: 'message',
      parentId: null,
      message: { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(16 * 1024) }] },
    },
  ];
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join('\n'));
  return { root, path, entries };
}

it('enforces the worker result transport ceiling on selected raw media', async () => {
  const { root, path, entries } = fixture();
  try {
    const signal = AbortSignal.timeout(10_000);
    await expect(readHistoryFile(path, { signal, maxTransferBytes: 1024 })).rejects.toMatchObject({ reason: 'limit' });
    await expect(readHistoryFile(path, { signal })).resolves.toMatchObject({ entries: entries.slice(1) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('bounds queued reads and releases the active slot after cancellation', async () => {
  const { root, path } = fixture();
  try {
    const controllers = Array.from({ length: 33 }, () => new AbortController());
    const completion = Promise.allSettled(controllers.map(({ signal }) => readHistoryFile(path, { signal })));
    await expect(readHistoryFile(path, { signal: AbortSignal.timeout(10_000) })).rejects.toMatchObject({
      reason: 'limit',
    });
    for (const controller of controllers) controller.abort();
    expect((await completion).every(({ status }) => status === 'rejected')).toBe(true);
    await expect(readHistoryFile(path, { signal: AbortSignal.timeout(10_000) })).resolves.toMatchObject({
      leafId: 'message',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
