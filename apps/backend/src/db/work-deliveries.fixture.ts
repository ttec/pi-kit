import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { DatabaseService } from './database.service';
import { InstanceRepository } from './instance.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';
import { VoiceHistoryRepository } from './voice-history.repository';
import { WorkDeliveriesRepository } from './work-deliveries.repository';
import { VoiceConversationReceiptRepository } from './voice-conversation-receipt.repository';
import { VoiceSessionRepository } from './voice-session.repository';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

/** Voice storage fixture; asynchronous repository adaptation is tracked by MS3. */
export function workDeliveryFixture() {
  const root = mkdtempSync(join(tmpdir(), 'pk-work-delivery-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'profile');
  let database!: DatabaseService;
  let repository!: WorkDeliveriesRepository;
  let history!: VoiceHistoryRepository;
  const open = () => {
    database = new DatabaseService({ dataDir });
    const instance = new InstanceRepository(database);
    history = new VoiceHistoryRepository(database, new VoiceSessionWriteGuard(database, { now: () => Date.now() }));
    repository = new WorkDeliveriesRepository(database);
    return instance.instanceId;
  };
  const owner = open();
  const close = () => {
    database.onApplicationShutdown();
  };
  cleanup.push(close);
  return {
    root,
    dataDir,
    get database() {
      return database;
    },
    get repository() {
      return repository;
    },
    get history() {
      return history;
    },
    voice() {
      const ref = { instanceId: owner, voiceChatId: randomUUID() };
      const clock = { now: () => Date.now() };
      const guard = new VoiceSessionWriteGuard(database, clock);
      const receipts = new VoiceConversationReceiptRepository(database, guard, history);
      const sessions = new VoiceSessionRepository(database, guard, receipts);
      database.db
        .prepare('INSERT INTO voice_chats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          ref.voiceChatId,
          randomUUID(),
          'fingerprint',
          '/project',
          'Voice',
          clock.now(),
          'test-plugin',
          'test-profile',
          1,
          '{}',
          '{}',
          0,
          '{"pluginVersion":"1"}',
        );
      const start = sessions.start({ voiceChatRef: ref, startId: randomUUID(), surfaceId: 'surface-a' });
      if (start.kind !== 'assigned') throw new Error('Expected assignment');
      const authority = sessions.binding(start.status.session);
      sessions.ready(authority);
      return {
        ref,
        sessions,
        sender: {
          original: { callerId: 'authenticated-complete-caller-scope', selectedTarget: 'current' as const },
          authority,
        },
      };
    },
    close,
    open,
    envelope: {
      requestId: randomUUID(),
      threadRef: { instanceId: owner, threadId: 'work' },
      text: 'original',
      images: [{ data: 'image-bytes', mimeType: 'image/png' }],
      fileRefs: ['file.txt'],
      chips: [{ kind: 'skill' as const, name: 'skill', pinned: true }],
      options: { delivery: 'steer' as const },
    },
    reopen() {
      close();
      open();
    },
  };
}
