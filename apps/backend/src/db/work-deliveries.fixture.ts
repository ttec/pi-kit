import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach } from 'vitest';
import { DatabaseService } from './database.service';
import { InstanceRepository } from './instance.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';
import { VoiceHistoryRepository } from './voice-history.repository';
import { WorkDeliveryContinuityService, type WorkWitness } from './work-delivery-continuity.service';
import { WorkDeliveriesRepository } from './work-deliveries.repository';
import { VoiceConversationReceiptRepository } from './voice-conversation-receipt.repository';
import { VoiceSessionRepository } from './voice-session.repository';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

/** Storage fixture only: not a production enrollment authority or evidence that an owner is fresh. */
export function workDeliveryFixture(enrolled = true) {
  const root = mkdtempSync(join(tmpdir(), 'pk-work-delivery-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'profile');
  let database!: DatabaseService;
  let continuity!: WorkDeliveryContinuityService;
  let repository!: WorkDeliveriesRepository;
  let history!: VoiceHistoryRepository;
  let key: string | undefined;
  const open = () => {
    database = new DatabaseService({ dataDir }, { key });
    const instance = new InstanceRepository(database);
    continuity = new WorkDeliveryContinuityService(database);
    history = new VoiceHistoryRepository(database, new VoiceSessionWriteGuard(database, { now: () => Date.now() }));
    repository = new WorkDeliveriesRepository(database, history, continuity);
    return instance.instanceId;
  };
  const owner = open();
  const close = () => {
    continuity.beforeApplicationShutdown();
    database.onApplicationShutdown();
  };
  cleanup.push(close);
  if (enrolled) {
    const witness: WorkWitness = {
      version: 1,
      scope: continuity.scope,
      ownerInstanceId: owner,
      registerId: randomUUID(),
      witnessId: randomUUID(),
      revision: 0,
      token: randomUUID(),
    };
    const external = new Database(continuity.path);
    external.pragma('journal_mode = PERSIST');
    external.pragma('synchronous = EXTRA');
    external.exec(
      'CREATE TABLE continuity (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), record_json TEXT NOT NULL)',
    );
    external.prepare('INSERT INTO continuity VALUES (1, ?)').run(JSON.stringify(witness));
    external.close();
    database.durable(() =>
      database.db
        .transaction(() => {
          database.db.prepare('INSERT INTO work_delivery_enrollment VALUES (1, ?)').run(
            JSON.stringify({
              state: 'ready',
              attestationVersion: 1,
              attestedAt: new Date().toISOString(),
              witness,
            }),
          );
          database.db.prepare('INSERT INTO work_delivery_continuity VALUES (1, ?)').run(JSON.stringify(witness));
        })
        .immediate(),
    );
  }
  return {
    root,
    dataDir,
    get database() {
      return database;
    },
    get continuity() {
      return continuity;
    },
    get repository() {
      return repository;
    },
    get history() {
      return history;
    },
    registerSnapshot() {
      const witness = new Database(continuity.path, { readonly: true, fileMustExist: true });
      try {
        const rows = Object.fromEntries(
          [
            'work_deliveries',
            'work_sender_intents',
            'work_delivery_attempts',
            'work_delivery_confirmations',
            'work_delivery_retired_targets',
            'work_queue_predecessors',
            'voice_history',
            'voice_handoff_history',
            'work_delivery_continuity',
          ].map((table) => [table, database.db.prepare(`SELECT * FROM ${table}`).all()]),
        );
        return { ...rows, witness: witness.prepare('SELECT record_json FROM continuity').get() };
      } finally {
        witness.close();
      }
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
    encrypt(nextKey: string) {
      close();
      key = nextKey;
      open();
    },
    envelope: {
      requestId: randomUUID(),
      threadRef: { instanceId: owner, threadId: 'work' },
      text: 'original',
      images: [{ data: 'image-bytes', mimeType: 'image/png' }],
      fileRefs: ['file.txt'],
      chips: [{ kind: 'skill' as const, name: 'skill', pinned: true }],
      options: { delivery: 'steer' as const },
    },
    backup() {
      const backup = join(root, `backup-${randomUUID()}.sqlite`);
      close();
      copyFileSync(join(dataDir, 'pi-kit.sqlite'), backup);
      open();
      return backup;
    },
    restore(backup: string) {
      close();
      copyFileSync(backup, join(dataDir, 'pi-kit.sqlite'));
      open();
    },
    reopen() {
      close();
      open();
    },
  };
}
