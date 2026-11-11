import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { VoiceWorkAssignment } from '@pi-kit/protocol';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import type { DatabaseService } from '../db/database.service';
import type { HistoryMetadataRepository } from '../db/history-metadata.repository';
import type { InstanceRepository } from '../db/instance.repository';
import type { MetaRepository } from '../db/meta.repository';
import type { PeersRepository } from '../db/peers.repository';
import type { VoiceSessionRepository } from '../db/voice-session.repository';
import { VoiceWriteRejected, type VoiceSessionWriteGuard } from '../db/voice-session-write-guard';
import { VoiceWorkAssignmentsRepository } from '../db/voice-work-assignments.repository';
import type { ThreadsService } from '../threads/threads.service';
import type { VoiceChatsService } from './voice-chats.service';
import type { WorkChatCreationService } from './work-chat-creation.service';
import { WorkRoutingService, type RoutingCall, type WorkRoutingContext } from './work-routing.service';

const local = '11111111-1111-4111-8111-111111111111';
const remote = '22222222-2222-4222-8222-222222222222';
const source = { instanceId: local, voiceChatId: '33333333-3333-4333-8333-333333333333' };
const project = { instanceId: local, cwd: '/voice-project' };
const otherProject = { instanceId: local, cwd: '/other-project' };
const remoteProject = { instanceId: remote, cwd: 'D:/remote-project' };
const idle = { type: 'work', activity: 'idle', runActive: false, queuedCount: 0 } as const;
const waiting = { ...idle, activity: 'waiting' } as const;

function fixture() {
  const db = new Database(':memory:');
  db.exec(
    "CREATE TABLE voice_chats (id TEXT PRIMARY KEY); INSERT INTO voice_chats VALUES ('" + source.voiceChatId + "')",
  );
  db.exec(readFileSync(new URL('../db/migrations/0014_voice_work_routing.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../db/migrations/0016_voice_work_commands.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../db/migrations/0020_voice_work_activation.sql', import.meta.url), 'utf8'));
  const database = { db, durable: <T>(callback: () => T) => callback() } as DatabaseService;
  let connected = true;
  let granted = true;
  let revision = 1;
  let now = Date.now() - 8 * 86_400_000;
  const guard = {
    now: () => now,
    assertAllowed: (connection: typeof db, authority: { request: { session: { generation: number } } }) => {
      expect(connection).toBe(db);
      expect(connection.inTransaction).toBe(true);
      if (!connected || authority.request.session.generation !== 4) throw new VoiceWriteRejected('stale');
    },
  } as unknown as VoiceSessionWriteGuard;
  const records = new VoiceWorkAssignmentsRepository(database, guard);
  const chats = new Map<
    string,
    {
      id: string;
      cwd: string;
      title: string;
      summary: string | null;
      status: VoiceWorkAssignment['chat']['status'];
    }
  >([
    ['alpha', { id: 'alpha', cwd: project.cwd, title: 'Straße', summary: null, status: waiting }],
    ['beta', { id: 'beta', cwd: otherProject.cwd, title: 'Other', summary: 'Actual summary', status: idle }],
  ]);
  const service = new WorkRoutingService(
    { instanceId: local, identity: () => ({ instanceId: local, name: 'Local' }) } as InstanceRepository,
    {
      get: (owner: string) => (owner === remote && granted ? { state: 'active', pairId: 'pair', revision } : undefined),
      list: () => [],
    } as unknown as PeersRepository,
    {
      listWorkspaces: () => [
        { cwd: project.cwd, name: 'Voice project' },
        { cwd: otherProject.cwd, name: 'Other project' },
      ],
    } as MetaRepository,
    {
      voiceWorkChats: (cwd?: string) => [...chats.values()].filter((chat) => cwd === undefined || chat.cwd === cwd),
      voiceWorkChat: (id: string) => chats.get(id),
    } as unknown as ThreadsService,
    {
      get: (ref: typeof source) =>
        ref.instanceId === local && ref.voiceChatId === source.voiceChatId
          ? { voiceChatRef: source, projectRef: project }
          : undefined,
    } as unknown as VoiceChatsService,
    {} as VoiceSessionRepository,
    records,
    { cursorSigningKey: () => Buffer.alloc(32, 7) } as HistoryMetadataRepository,
    {} as WorkChatCreationService,
  );
  const context: WorkRoutingContext = {
    principalId: 'owner',
    connectionId: 'connection',
    assertCurrent: () => undefined,
    source,
    live: {
      session: { voiceChatRef: source, sessionId: randomUUID(), generation: 4 },
      surfaceId: 'surface',
      pluginId: 'profile',
      fixedConfigHash: 'a'.repeat(64),
    },
  };
  const call = <Op extends RoutingCall['op']>(
    op: Op,
    params: Extract<RoutingCall, { op: Op }>['params'],
    as = context,
  ) => service.execute({ v: 1, callId: randomUUID(), op, params }, as);
  return {
    call,
    context,
    db,
    chats,
    records,
    service,
    disconnect: () => (connected = false),
    revoke: () => (granted = false),
    renew: () => ++revision,
    setNow: () => (now = Date.now()),
  };
}

describe('voice work routing', () => {
  it('uses the saved voice project by default and never changes it when selecting other work', async () => {
    const f = fixture();
    try {
      const selected = await f.call('setCurrentChat', { threadRef: { instanceId: local, threadId: 'beta' } });
      expect(selected).toMatchObject({ ok: true });
      expect(await f.call('findChats', { type: 'work', scope: 'project', query: 'STRASSE' })).toMatchObject({
        ok: true,
        result: { items: [{ title: 'Straße', projectRef: project }] },
      });
      expect(await f.call('listWorkingChats', { filter: 'all' })).toMatchObject({
        ok: true,
        result: { items: [{ isCurrent: true, use: 'selected', chat: { title: 'Other' } }] },
      });
      await f.service.recordRead(f.context, { instanceId: local, threadId: 'alpha' });
      expect(f.records.list(source).map(({ isCurrent, use }) => ({ isCurrent, use }))).toEqual([
        { isCurrent: true, use: 'selected' },
        { isCurrent: false, use: 'read' },
      ]);
      expect(await f.call('listWorkingChats', { filter: 'inactive' })).toMatchObject({
        ok: true,
        result: { items: [{ chat: { title: 'Straße', status: waiting }, use: 'read' }] },
      });

      const beforeRead = f.service.currentTargetRevision(source);
      await f.service.recordRead(f.context, { instanceId: local, threadId: 'beta' });
      expect(f.service.currentTargetRevision(source)).toBe(beforeRead);
      await f.call('setCurrentChat', { threadRef: { instanceId: local, threadId: 'alpha' } });
      await f.call('setCurrentChat', { threadRef: { instanceId: local, threadId: 'beta' } });
      expect(f.service.currentTargetRevision(source)).not.toBe(beforeRead);

      f.disconnect();
      expect(await f.call('setCurrentChat', { threadRef: { instanceId: local, threadId: 'alpha' } })).toMatchObject({
        ok: false,
        error: { code: 'SESSION_STALE' },
      });
      f.chats.delete('beta');
      expect(await f.call('listWorkingChats', { filter: 'all' })).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND' },
      });
      expect(f.records.list(source)[0]).toMatchObject({ isCurrent: true, chat: { title: 'Other' } });
    } finally {
      f.db.close();
    }
  });

  it('binds bounded pages to the same source, query, and authenticated connection', async () => {
    const f = fixture();
    try {
      for (let i = 0; i < 51; i++) {
        const id = 'fixture-' + i;
        f.chats.set(id, { id, cwd: project.cwd, title: 'Fixture', summary: null, status: idle });
      }
      const params = { type: 'work', scope: 'project' } as const;
      const first = await f.call('findChats', params);
      expect(first.ok && 'items' in first.result && first.result.items).toHaveLength(50);
      const cursor = first.ok && 'nextCursor' in first.result ? first.result.nextCursor : undefined;
      expect(cursor).toBeDefined();
      expect(await f.call('findChats', { ...params, cursor }, { ...f.context, connectionId: 'other' })).toMatchObject({
        ok: false,
        error: { code: 'CURSOR_MISMATCH' },
      });
      const second = await f.call('findChats', { ...params, cursor });
      expect(second.ok && 'items' in second.result && second.result.items).toHaveLength(2);
    } finally {
      f.db.close();
    }
  });

  it('requires an explicit registered foreign project and rejects replies after peer grant change', async () => {
    const f = fixture();
    try {
      const routed: RoutingCall[] = [];
      const context = {
        ...f.context,
        allowRemote: true,
        remote: async (_owner: string, call: RoutingCall) => {
          routed.push(call);
          f.renew();
          return { v: 1, callId: call.callId, ok: true, result: { items: [] } };
        },
      };
      expect(await f.call('findChats', { scope: 'project', instanceId: remote }, context)).toMatchObject({
        ok: false,
        error: { code: 'INVALID_ARGUMENT' },
      });
      expect(routed).toHaveLength(0);
      expect(await f.call('findChats', { scope: 'project', projectRef: remoteProject }, context)).toMatchObject({
        ok: false,
        error: { code: 'ACCESS_DENIED' },
      });
      expect(routed).toMatchObject([{ op: 'findChats', params: { instanceId: remote, projectRef: remoteProject } }]);
      f.revoke();
      expect(await f.call('findChats', { scope: 'allProjects', instanceId: remote }, context)).toMatchObject({
        ok: false,
        error: { code: 'ACCESS_DENIED' },
      });
      expect(routed).toHaveLength(1);
    } finally {
      f.db.close();
    }
  });
});
