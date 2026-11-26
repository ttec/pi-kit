import { expect, it, vi } from 'vitest';
import { VoiceLiveService } from './voice-live.service';

it('invalidates an old audio callback synchronously while replacement cleanup is awaiting storage', async () => {
  let release!: () => void;
  const storage = new Promise<void>((resolve) => {
    release = resolve;
  });
  const subject = Object.create(VoiceLiveService.prototype) as any;
  const instanceId = 'instance';
  subject.projects = { instanceId };
  subject.runtimes = new Map();
  subject.surfaces = { assertCurrent: vi.fn() };
  subject.records = { sessionClosed: () => storage };
  const runtime = (id: string, generation: number) => ({
    authority: { session: { sessionId: id, generation, voiceChatRef: { instanceId, voiceChatId: 'chat' } } },
    surface: {},
    fenced: false,
    ending: false,
    captions: { close: vi.fn() },
    revoke: new Set([vi.fn()]),
    secrets: new Set(['private']),
    pending: new Set(),
  });
  const old = runtime('old', 1),
    current = runtime('current', 2);
  subject.runtimes.set('old', old);
  const queuedOldAudio = () => subject.assertAudioRuntime(old);
  expect(queuedOldAudio).not.toThrow();
  const cleanup = subject.fence(old);
  subject.runtimes.set('current', current);
  expect(old.fenced).toBe(true);
  expect(queuedOldAudio).toThrow(/stale/);
  expect(() => subject.assertAudioRuntime(current)).not.toThrow();
  release();
  await cleanup;
  expect(queuedOldAudio).toThrow(/stale/);
  expect(subject.runtimes.get('current')).toBe(current);
});
