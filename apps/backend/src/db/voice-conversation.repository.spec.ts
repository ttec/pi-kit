import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseService } from './database.service';
import { InstanceRepository } from './instance.repository';
import { VoiceSessionRepository } from './voice-session.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';
import { VoiceHistoryRepository } from './voice-history.repository';
import { VoiceInputRepository } from './voice-input.repository';
import { VoiceStateRepository } from './voice-state.repository';
import { VoiceConversationReceiptRepository } from './voice-conversation-receipt.repository';
import { ConversationRecordsService } from '../voice/conversation-records.service';
import { VoiceHistorySource } from '../voice/voice-history-source.service';
import { HistorySnapshots } from '../threads/history-snapshots';
import { HistoryCursorStore } from '../threads/history-cursors';
import { HistoryBudget } from '../threads/history-budget';

const directories: string[] = [];
const databases: DatabaseService[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.onApplicationShutdown();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('visible voice history source', () => {
  it('reads the reserved head as local metadata including a hidden open transcript position', () => {
    const f = fixture();
    f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'visible first' });
    f.history.transcript(f.authority, {
      utteranceId: randomUUID(),
      revision: 1,
      role: 'assistant',
      phase: 'partial',
      text: 'hidden second',
    });
    expect(f.history.head(f.ref)).toBe(2);
    expect(() => f.history.head({ ...f.ref, instanceId: randomUUID() })).toThrow();
  });

  function reader(f: ReturnType<typeof fixture>) {
    const source = new VoiceHistorySource(f.history);
    const snapshots = new HistorySnapshots(new HistoryCursorStore(Buffer.alloc(32, 7)), () => ({
      patterns: [{ kind: 'custom', pattern: /custom secret/g, noTail: true }],
      identity: 'policy-1',
    }));
    const access = {
      authorize: () => ({ principalId: 'principal', connectionId: 'connection', ownerInstanceId: f.ref.instanceId }),
    };
    const open = (cursor?: string) =>
      snapshots.open(access, source, { type: 'voice', ...f.ref }, 'getChatHistory', { kind: 'all' }, cursor);
    return { source, snapshots, open };
  }

  it('redacts only safe visible rows and keeps appended later finalizations outside a frozen prefix stable', async () => {
    const f = fixture();
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
    f.inputs.submit(f.authority, { inputId: randomUUID(), text: `custom secret ${secret}` });
    f.state.save(f.authority, { ...checkpoint(1), state: { operationalOnly: 'never in history' } });
    const r = reader(f);
    const first = await r.open();
    expect(first.items).toHaveLength(1);
    expect(first.items[0].text).toContain('[redacted custom]');
    expect(first.items[0].text).not.toContain(secret);
    expect(JSON.stringify(first.items)).not.toContain('operationalOnly');
    const cursor = await r.snapshots.finish(first, { offset: 0 });
    const later = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'transient late',
    };
    f.history.transcript(f.authority, later);
    f.history.transcript(f.authority, { ...later, revision: 2, phase: 'final', text: 'later final' });
    const resumed = await r.open(cursor);
    expect(resumed.items).toEqual(first.items);
    expect(resumed.snapshotId).toBe(first.snapshotId);
  });

  it('invalidates a frozen prefix when an included reservation finalizes or a handoff status changes', async () => {
    const f = fixture();
    const partial = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'not visible',
    };
    f.history.transcript(f.authority, partial);
    f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'visible after reservation' });
    const r = reader(f);
    const prior = await r.open();
    expect(prior.entries).toHaveLength(2);
    expect(prior.items).toHaveLength(1);
    const cursor = await r.snapshots.finish(prior, { offset: 0 });
    f.history.transcript(f.authority, { ...partial, revision: 2, phase: 'final', text: 'late final' });
    await expect(r.open(cursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    const request = {
      text: 'handoff',
      handoff: {
        requestId: randomUUID(),
        threadRef: { instanceId: f.ref.instanceId, threadId: 'work' },
        status: 'queued',
      },
    };
    f.database.durable(() =>
      f.database.db.transaction(() => f.history.appendHandoff(f.database.db, f.authority, request)).immediate(),
    );
    const withHandoff = await r.open();
    const handoffCursor = await r.snapshots.finish(withHandoff, { offset: 0 });
    f.database.durable(() =>
      f.database.db
        .transaction(() => f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'visible'))
        .immediate(),
    );
    await expect(r.open(handoffCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
  });

  it('rechecks captured row revisions after projection and rejects a different owner before reading', async () => {
    const f = fixture();
    const partial = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'transient',
    };
    f.history.transcript(f.authority, partial);
    const r = reader(f);
    const project = r.source.project.bind(r.source);
    r.source.project = (entries, patterns, budget) => {
      f.history.transcript(f.authority, { ...partial, phase: 'final', text: 'changed during projection' });
      return project(entries, patterns, budget);
    };
    await expect(r.open()).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    await expect(
      r.source.read({ type: 'voice', ...f.ref, instanceId: randomUUID() }, new HistoryBudget()),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('keeps the backend responsive under a configured pathological regex and reuses the query deadline', async () => {
    const f = fixture();
    f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'a'.repeat(26) });
    const source = new VoiceHistorySource(f.history);
    const budget = new HistoryBudget(500);
    const branch = await source.read({ type: 'voice', ...f.ref }, budget);
    const projection = source.project(branch.entries, [{ kind: 'configured', pattern: /(a+)+b/g }], budget);
    const rejected = expect(projection).rejects.toMatchObject({ code: 'HISTORY_LIMIT_EXCEEDED' });
    const heartbeat = new Promise((resolve) => setImmediate(() => resolve('responsive')));
    expect(await Promise.race([heartbeat, projection.catch(() => 'expired')])).toBe('responsive');
    await rejected;
    await expect(source.project(branch.entries, [], new HistoryBudget())).resolves.toHaveLength(1);
  });

  it('invalidates the prefix revision even when later delivery updates restore the same visible status', async () => {
    const f = fixture();
    const request = {
      text: 'handoff',
      handoff: {
        requestId: randomUUID(),
        threadRef: { instanceId: f.ref.instanceId, threadId: 'work' },
        status: 'queued',
      },
    };
    f.database.durable(() =>
      f.database.db.transaction(() => f.history.appendHandoff(f.database.db, f.authority, request)).immediate(),
    );
    const r = reader(f);
    const prior = await r.open();
    const cursor = await r.snapshots.finish(prior, { offset: 0 });
    f.database.durable(() =>
      f.database.db
        .transaction(() => {
          f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'unknown');
          f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 1, 'queued');
        })
        .immediate(),
    );
    await expect(r.open(cursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
  });

  it('invalidates an invisible reservation discard and fails closed on an invalid source revision', async () => {
    const f = fixture();
    f.history.transcript(f.authority, {
      role: 'assistant',
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial',
      text: 'partial only',
    });
    f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'visible' });
    const r = reader(f);
    const prior = await r.open();
    const cursor = await r.snapshots.finish(prior, { offset: 0 });
    f.sessions.recover();
    f.history.discardTerminalReservations();
    expect(
      f.history
        .read(f.ref)
        .entries.filter((entry) => entry.item)
        .map((entry) => entry.item),
    ).toEqual(prior.items);
    await expect(r.open(cursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    r.source.revision = () => Number.NaN;
    await expect(r.open()).rejects.toMatchObject({ code: 'HISTORY_CORRUPT' });
  });
});

function fixture(key?: string, ready = true) {
  const dir = mkdtempSync(join(tmpdir(), 'pk-conversation-'));
  directories.push(dir);
  let now = 1_000_000;
  const clock = { now: () => now };
  function open() {
    const database = new DatabaseService({ dataDir: dir }, { key });
    databases.push(database);
    const guard = new VoiceSessionWriteGuard(database, clock);
    const history = new VoiceHistoryRepository(database, guard);
    const inputs = new VoiceInputRepository(database, guard, history);
    const state = new VoiceStateRepository(database, guard, history);
    const receipts = new VoiceConversationReceiptRepository(database, guard, history);
    const sessions = new VoiceSessionRepository(database, guard, receipts);
    return { database, guard, history, inputs, state, receipts, sessions };
  }
  const db = open();
  const ref = { instanceId: new InstanceRepository(db.database).instanceId, voiceChatId: randomUUID() };
  db.database.db
    .prepare('INSERT INTO voice_chats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      ref.voiceChatId,
      randomUUID(),
      'fingerprint',
      '/project',
      'Voice',
      now,
      'test-plugin',
      'test-profile',
      1,
      '{}',
      '{}',
      0,
      '{"pluginVersion":"1"}',
    );
  const start = db.sessions.start({ voiceChatRef: ref, startId: randomUUID(), surfaceId: 'surface-a' });
  if (start.kind !== 'assigned') throw new Error('Expected assignment');
  const authority = db.sessions.binding(start.status.session);
  if (ready) db.sessions.ready(authority);
  return {
    ...db,
    authority,
    ref,
    open,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function checkpoint(throughHistorySeq = 0, expectedRevision = 0) {
  return { writeId: randomUUID(), expectedRevision, throughHistorySeq, formatVersion: 1, state: { messages: [] } };
}

it.each(['pluginReady', 'pluginFailed'] as const)('commits %s transition and lifecycle receipt atomically', (type) => {
  const f = fixture(undefined, false);
  const event = {
    v: 1 as const,
    eventId: randomUUID(),
    session: f.authority.session,
    seq: 1,
    ...(type === 'pluginReady'
      ? { type, payload: { throughHistorySeq: 0 } }
      : {
          type,
          payload: {
            error: { code: 'PLUGIN_UNAVAILABLE' as const, message: 'Unavailable.', recovery: 'none' as const },
          },
        }),
  };
  f.receipts.observe(f.authority, event);
  f.database.db.exec(
    "CREATE TRIGGER fail_lifecycle BEFORE UPDATE ON voice_received_events BEGIN SELECT RAISE(ABORT, 'completion failed'); END",
  );
  expect(() => f.sessions.lifecycle(f.authority, event)).toThrow(/completion failed/);
  expect(f.sessions.status(f.ref)?.state).toBe('starting');
  expect(f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 0 });
  f.database.db.exec('DROP TRIGGER fail_lifecycle');
  expect(f.sessions.lifecycle(f.authority, event).state).toBe(type === 'pluginReady' ? 'connected' : 'ending');
  expect(f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 1 });
});

it('retains the actual deadline transition when rejecting a late ready event', () => {
  const f = fixture(undefined, false);
  const event = {
    v: 1 as const,
    eventId: randomUUID(),
    session: f.authority.session,
    seq: 1,
    type: 'pluginReady' as const,
    payload: { throughHistorySeq: 0 },
  };
  f.receipts.observe(f.authority, event);
  f.advance(20_000);
  expect(() => f.sessions.lifecycle(f.authority, event)).toThrow(/inactive/);
  expect(f.sessions.status(f.ref)?.state).toBe('ending');
  expect(f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 0 });
});

describe('confirmed voice conversation storage', () => {
  it('stores exact typed text once, reconciles explicit echoes, and fences ambiguous adapter attempts', () => {
    const f = fixture();
    const input = { inputId: randomUUID(), text: '  exact input\n' };
    const stored = f.inputs.submit(f.authority, input);
    expect(stored.inputStatus).toBe('stored');
    expect(f.inputs.submit(f.authority, input)).toEqual(stored);
    expect(() => f.inputs.submit(f.authority, { ...input, text: 'changed' })).toThrow(/ID_CONFLICT/);
    const echo = f.history.transcript(f.authority, {
      role: 'user',
      inputId: input.inputId,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'final',
      text: 'normalized echo',
    });
    expect(echo.messageId).toBe(stored.messageId);
    expect(
      f.history
        .read(f.ref)
        .entries.filter((entry) => entry.item)
        .map((entry) => entry.item?.text),
    ).toEqual([input.text]);
    const second = f.inputs.submit(f.authority, { ...input, inputId: randomUUID() });
    expect(second.messageId).not.toBe(stored.messageId);
    expect(() =>
      f.history.transcript(f.authority, {
        role: 'user',
        inputId: randomUUID(),
        utteranceId: randomUUID(),
        revision: 1,
        phase: 'final',
        text: input.text,
      }),
    ).toThrow(/INPUT_NOT_FOUND/);
    expect(f.history.read(f.ref).entries).toHaveLength(2);
    expect(f.inputs.claimApplication(f.authority, input.inputId)).toEqual({
      claimed: true,
      ...stored,
      inputStatus: 'unknown',
    });
    expect(f.inputs.claimApplication(f.authority, input.inputId).claimed).toBe(false);
    f.database.onApplicationShutdown();
    const reopened = f.open();
    expect(reopened.inputs.submit(f.authority, input).inputStatus).toBe('unknown');
    expect(reopened.inputs.claimApplication(f.authority, input.inputId).claimed).toBe(false);
    expect(() => reopened.inputs.applied(f.authority, { inputId: input.inputId, messageId: 'wrong' })).toThrow(
      /ID_CONFLICT/,
    );
    expect(
      reopened.inputs.applied(f.authority, { inputId: stored.inputId, messageId: stored.messageId }).inputStatus,
    ).toBe('applied');
  });

  it('preserves reserved order and late finals across a checkpoint and encrypted reopen', () => {
    const f = fixture('a'.repeat(64));
    const first = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'transient secret',
    };
    const reservation = f.history.transcript(f.authority, first);
    const later = f.history.transcript(f.authority, {
      ...first,
      utteranceId: randomUUID(),
      phase: 'final',
      text: 'second',
    });
    expect(() => f.state.save(f.authority, checkpoint(later.historySeq))).toThrow(/HISTORY_INCOMPLETE/);
    const request = { ...checkpoint(0), state: { includedMessageIds: [later.messageId] } };
    const saved = f.state.save(f.authority, request);
    expect(saved.throughHistorySeq).toBe(0);
    const final = { ...first, revision: 2, phase: 'final' as const, text: 'first' };
    expect(f.history.transcript(f.authority, final)).toMatchObject({ ...reservation, revision: 2 });
    expect(f.history.transcript(f.authority, final)).toMatchObject({ ...reservation, revision: 2 });
    expect(() => f.history.transcript(f.authority, { ...final, text: 'correction' })).toThrow(/ID_CONFLICT/);
    f.database.onApplicationShutdown();
    const reopened = f.open();
    expect(reopened.history.read(f.ref).entries.map((entry) => entry.item?.text)).toEqual(['first', 'second']);
    expect(reopened.state.load(f.ref, f.authority, [1])?.state).toEqual(request.state);
    expect(reopened.state.save(f.authority, request)).toEqual(saved);
  });

  it('replays the exact committed checkpoint and rejects changed IDs, stale CAS and incompatible resume', () => {
    const f = fixture();
    const request = checkpoint();
    const receipt = f.state.save(f.authority, request);
    expect(f.state.save(f.authority, request)).toEqual(receipt);
    expect(() => f.state.save(f.authority, { ...request, state: { changed: true } })).toThrow(/ID_CONFLICT/);
    expect(() => f.state.save(f.authority, checkpoint())).toThrow(/REVISION_CONFLICT/);
    expect(() => f.state.load(f.ref, f.authority, [2])).toThrow(/STATE_INCOMPATIBLE/);
    expect(() => f.state.load(f.ref, { ...f.authority, fixedConfigHash: 'f'.repeat(64) }, [1])).toThrow(
      /STATE_INCOMPATIBLE/,
    );
  });

  it('rolls back checkpoint and input receipts on actual SQLite write failure', () => {
    const f = fixture();
    const first = f.state.save(f.authority, checkpoint());
    f.database.db.exec(
      "CREATE TRIGGER reject_state BEFORE INSERT ON voice_checkpoints BEGIN SELECT RAISE(ABORT, 'disk failure'); END",
    );
    expect(() => f.state.save(f.authority, checkpoint(0, first.revision))).toThrow(/disk failure/);
    expect(f.state.load(f.ref, f.authority, [1])?.revision).toBe(first.revision);
    f.database.db.exec(
      "CREATE TRIGGER reject_input BEFORE INSERT ON voice_inputs BEGIN SELECT RAISE(ABORT, 'input disk failure'); END",
    );
    expect(() => f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'lost' })).toThrow(/input disk failure/);
    expect(f.history.read(f.ref).entries).toEqual([]);
  });

  it('rejects malformed and oversized state/text before admitting a durable mutation', () => {
    const f = fixture();
    expect(() => f.inputs.submit(f.authority, { inputId: randomUUID(), text: '😀'.repeat(16385) })).toThrow();
    expect(f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'x'.repeat(65536) }).historySeq).toBe(1);
    for (const state of [{ data: 'x'.repeat(4 * 1024 * 1024) }, { data: Number.NaN }, { date: new Date() }]) {
      expect(() => f.state.save(f.authority, { ...checkpoint(), state })).toThrow();
    }
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => f.state.save(f.authority, { ...checkpoint(), state: cyclic })).toThrow();
    expect(f.state.load(f.ref, f.authority, [1])).toBeUndefined();
  });

  it('permits only previously admitted finals/checkpoints during ending and fences the replaced generation', () => {
    const f = fixture();
    const utterance = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'draft',
    };
    f.history.transcript(f.authority, utterance);
    const request = checkpoint(1);
    f.state.admit(f.authority, request.writeId);
    f.sessions.end(f.authority.session, f.authority.surfaceId, { endId: randomUUID(), reason: 'hangup' });
    expect(() => f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'late' })).toThrow(/inactive/);
    expect(() =>
      f.history.transcript(f.authority, { ...utterance, utteranceId: randomUUID(), phase: 'final' }),
    ).toThrow();
    f.history.transcript(f.authority, { ...utterance, revision: 2, phase: 'final', text: 'saved' });
    f.state.save(f.authority, request);
    f.advance(10000);
    f.sessions.maintain();
    expect(() =>
      f.history.transcript(f.authority, { ...utterance, revision: 2, phase: 'final', text: 'saved' }),
    ).toThrow();
  });

  it('requires actual event completion and rejects underclaimed tail proof', () => {
    const f = fixture();
    const makeEvent = (seq: number) => ({
      v: 1 as const,
      eventId: randomUUID(),
      session: f.authority.session,
      seq,
      type: 'transcriptUpdated' as const,
      payload: {
        role: 'assistant' as const,
        utteranceId: randomUUID(),
        revision: 1,
        phase: 'final' as const,
        text: `text ${seq}`,
      },
    });
    const first = makeEvent(1);
    const tail = makeEvent(2);
    f.receipts.observe(f.authority, first);
    f.history.transcript(f.authority, first.payload, first);
    f.receipts.observe(f.authority, tail);
    const saved = f.state.save(f.authority, checkpoint(1));
    const endId = randomUUID();
    f.sessions.end(f.authority.session, f.authority.surfaceId, { endId, reason: 'hangup' });
    expect(
      f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 1,
      }),
    ).toEqual({ kind: 'pending' });
    expect(
      f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 2,
      }),
    ).toEqual({ kind: 'pending' });
  });

  it('closes only abandoned reservation gaps on recovery while preserving pending event evidence', () => {
    const f = fixture();
    f.history.transcript(f.authority, {
      role: 'assistant',
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial',
      text: 'never persisted',
    });
    expect(() => f.history.discardClosedReservations(f.authority.session)).toThrow();
    f.sessions.recover();
    expect(f.history.discardClosedReservations(f.authority.session)).toBe(1);
    expect(f.history.read(f.ref).entries).toMatchObject([{ state: 'discarded' }]);
    expect(f.history.read(f.ref).entries[0].item).toBeUndefined();
  });

  it('confirms finish only from a checkpoint and the actual contiguous completed event/history heads', () => {
    const f = fixture();
    const payload = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'final' as const,
      text: 'durable',
    };
    const event = {
      v: 1 as const,
      eventId: randomUUID(),
      session: f.authority.session,
      seq: 1,
      type: 'transcriptUpdated' as const,
      payload,
    };
    f.receipts.observe(f.authority, event);
    f.history.transcript(f.authority, payload, event);
    f.receipts.observe(f.authority, event);
    expect(() => f.receipts.observe(f.authority, { ...event, payload: { ...payload, text: 'changed' } })).toThrow(
      /ID_CONFLICT/,
    );
    const saved = f.state.save(f.authority, checkpoint(1));
    const endId = randomUUID();
    f.sessions.end(f.authority.session, f.authority.surfaceId, { endId, reason: 'hangup' });
    expect(
      f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 1,
      }),
    ).toEqual({ endId, outcome: 'saved', persistedStateRevision: 1, persistedHistorySeq: 1 });
    f.database.onApplicationShutdown();
    const reopened = f.open();
    expect(
      reopened.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 1,
      }),
    ).toMatchObject({ outcome: 'saved' });
  });

  it('does not turn a missing event or failed final into saved after terminal reservation cleanup', () => {
    const f = fixture();
    const payload = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'private transient',
    };
    f.history.transcript(f.authority, payload);
    const pending = {
      v: 1 as const,
      eventId: randomUUID(),
      session: f.authority.session,
      seq: 2,
      type: 'transcriptUpdated' as const,
      payload: { ...payload, phase: 'final' as const },
    };
    f.receipts.observe(f.authority, pending);
    f.database.db.exec(
      "CREATE TRIGGER reject_final BEFORE UPDATE OF item_json ON voice_history BEGIN SELECT RAISE(ABORT, 'final write failure'); END",
    );
    expect(() => f.history.transcript(f.authority, pending.payload, pending)).toThrow(/final write failure/);
    expect(f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 0 });
    expect(JSON.stringify(f.database.db.prepare('SELECT * FROM voice_history').all())).not.toContain(payload.text);
    const saved = f.state.save(f.authority, checkpoint());
    const endId = randomUUID();
    f.sessions.end(f.authority.session, f.authority.surfaceId, { endId, reason: 'hangup' });
    expect(
      f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 0,
        lastEventSeq: 2,
      }),
    ).toEqual({ kind: 'pending' });
    f.advance(10000);
    f.sessions.maintain();
    f.history.discardClosedReservations(f.authority.session);
    expect(f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 0 });
    expect(
      f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 2,
      }),
    ).toMatchObject({ outcome: 'timedOut', persistedHistorySeq: 0 });
  });

  it('serializes checkpoint CAS across two actual database connections and preserves the winning state', () => {
    const f = fixture();
    const other = f.open();
    const first = { ...checkpoint(), state: { winner: 1 } };
    const loser = { ...checkpoint(), state: { loser: 2 } };
    f.state.save(f.authority, first);
    expect(() => other.state.save(f.authority, loser)).toThrow(/REVISION_CONFLICT/);
    expect(other.state.load(f.ref, f.authority, [1])?.state).toEqual({ winner: 1 });
    expect(other.state.save(f.authority, first)).toEqual(f.state.save(f.authority, first));
  });

  it('keeps handoff acceptance and presentation atomic and revises only the existing row for delivery proof', () => {
    const f = fixture();
    const request = {
      text: 'Safe handoff description',
      handoff: {
        requestId: randomUUID(),
        threadRef: { instanceId: f.ref.instanceId, threadId: 'work' },
        status: 'queued',
      },
    };
    expect(() => f.history.appendHandoff(f.database.db, f.authority, request)).toThrow(/transaction/);
    const append = () =>
      f.database.durable(() =>
        f.database.db.transaction(() => f.history.appendHandoff(f.database.db, f.authority, request)).immediate(),
      );
    const stored = append();
    expect(append()).toEqual(stored);
    const before = f.history.read(f.ref).entries[0];
    expect(() =>
      f.database.durable(() =>
        f.database.db
          .transaction(() => {
            f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'visible');
            throw new Error('ledger failed');
          })
          .immediate(),
      ),
    ).toThrow(/ledger failed/);
    expect(f.history.read(f.ref).entries[0]).toEqual(before);
    f.sessions.recover();
    f.database.durable(() =>
      f.database.db
        .transaction(() => f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'visible'))
        .immediate(),
    );
    expect(f.history.read(f.ref).entries).toMatchObject([
      { id: stored.messageId, revision: 1, item: { handoff: { status: 'visible' } } },
    ]);
    expect(() =>
      f.database.durable(() =>
        f.database.db
          .transaction(() =>
            f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'failed'),
          )
          .immediate(),
      ),
    ).toThrow(/REVISION_CONFLICT/);
  });

  it('keeps higher partial revisions only in transient display and never revives a finalized transcript', () => {
    const f = fixture();
    const service = new ConversationRecordsService(f.history, f.inputs, f.state, f.receipts);
    const utteranceId = randomUUID();
    const make = (seq: number, revision: number, text: string, phase: 'partial' | 'final' = 'partial') => ({
      v: 1 as const,
      eventId: randomUUID(),
      session: f.authority.session,
      seq,
      type: 'transcriptUpdated' as const,
      payload: { role: 'assistant' as const, utteranceId, revision, text, phase },
    });
    service.acceptRecordEvent(f.authority, make(1, 2, 'transient higher'));
    service.acceptRecordEvent(f.authority, make(2, 2, 'same revision changed'));
    service.acceptRecordEvent(f.authority, make(3, 1, 'transient older'));
    expect(service.partial(f.authority.session.sessionId, utteranceId)?.text).toBe('transient higher');
    expect(JSON.stringify(f.database.db.prepare('SELECT * FROM voice_utterances').all())).not.toContain('transient');
    expect(() => service.acceptRecordEvent(f.authority, make(4, 1, 'old final', 'final'))).toThrow(/ID_CONFLICT/);
    service.acceptRecordEvent(f.authority, make(5, 3, 'confirmed', 'final'));
    expect(service.partial(f.authority.session.sessionId, utteranceId)).toBeUndefined();
    expect(() => service.acceptRecordEvent(f.authority, make(6, 4, 'late partial'))).toThrow(/ID_CONFLICT/);
    expect(f.history.read(f.ref).entries[0].item?.text).toBe('confirmed');
  });

  it('accepts the exact four MiB opaque JSON boundary and rejects one more byte and deep or accessor objects', () => {
    const f = fixture();
    const state = { data: 'x'.repeat(4 * 1024 * 1024 - 11) };
    expect(Buffer.byteLength(JSON.stringify(state))).toBe(4 * 1024 * 1024);
    expect(f.state.save(f.authority, { ...checkpoint(), state }).revision).toBe(1);
    expect(() => f.state.save(f.authority, { ...checkpoint(0, 1), state: { data: state.data + 'x' } })).toThrow();
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 65; i++) deep = { child: deep };
    expect(() => f.state.save(f.authority, { ...checkpoint(0, 1), state: deep })).toThrow();
    let getterCalled = false;
    const accessor = Object.defineProperty({}, 'value', {
      enumerable: true,
      get: () => {
        getterCalled = true;
        return 'hidden';
      },
    });
    expect(() => f.state.save(f.authority, { ...checkpoint(0, 1), state: accessor })).toThrow();
    expect(getterCalled).toBe(false);
  });

  it('rolls back admission and application claims and rejects stale surface/config/generation writes', () => {
    const f = fixture();
    const input = { inputId: randomUUID(), text: 'one' };
    f.inputs.submit(f.authority, input);
    f.database.db.exec(
      "CREATE TRIGGER reject_claim BEFORE UPDATE ON voice_inputs BEGIN SELECT RAISE(ABORT, 'claim failure'); END",
    );
    expect(() => f.inputs.claimApplication(f.authority, input.inputId)).toThrow(/claim failure/);
    expect(f.inputs.submit(f.authority, input).inputStatus).toBe('stored');
    f.database.db.exec('DROP TRIGGER reject_claim');
    const update = { role: 'assistant', utteranceId: randomUUID(), revision: 1, phase: 'final', text: 'blocked' };
    f.database.db.exec(
      "CREATE TRIGGER reject_history BEFORE INSERT ON voice_history BEGIN SELECT RAISE(ABORT, 'history failure'); END",
    );
    expect(() => f.history.transcript(f.authority, update)).toThrow(/history failure/);
    expect(
      f.database.db.prepare('SELECT 1 FROM voice_session_admissions WHERE operation_id = ?').get(update.utteranceId),
    ).toBeUndefined();
    for (const authority of [
      { ...f.authority, surfaceId: 'other' },
      { ...f.authority, pluginId: 'different' },
      { ...f.authority, fixedConfigHash: 'f'.repeat(64) },
      { ...f.authority, session: { ...f.authority.session, generation: f.authority.session.generation + 1 } },
    ]) {
      expect(() => f.state.save(authority, checkpoint())).toThrow(/stale/);
      expect(() => f.inputs.claimApplication(authority, input.inputId)).toThrow(/stale/);
      expect(() => f.history.transcript(authority, update)).toThrow(/stale/);
    }
  });

  it('keeps a completed event after a missing sequence pending and never invents a missing checkpoint receipt', () => {
    const f = fixture();
    const event = {
      v: 1 as const,
      eventId: randomUUID(),
      session: f.authority.session,
      seq: 2,
      type: 'transcriptUpdated' as const,
      payload: {
        role: 'assistant' as const,
        utteranceId: randomUUID(),
        revision: 1,
        phase: 'final' as const,
        text: 'second event',
      },
    };
    f.receipts.observe(f.authority, event);
    f.history.transcript(f.authority, event.payload, event);
    const endId = randomUUID();
    const request = checkpoint(1);
    f.state.admit(f.authority, request.writeId);
    f.sessions.end(f.authority.session, f.authority.surfaceId, { endId, reason: 'hangup' });
    expect(
      f.sessions.finish(f.authority, { endId, finalStateRevision: 0, throughHistorySeq: 1, lastEventSeq: 2 }),
    ).toEqual({ kind: 'pending' });
    const stored = f.state.save(f.authority, request);
    expect(
      f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: stored.revision,
        throughHistorySeq: 1,
        lastEventSeq: 2,
      }),
    ).toEqual({ kind: 'pending' });
    expect(
      f.database.db.transaction(() =>
        f.receipts.finishReceipt(f.database.db, f.authority.session, {
          endId,
          finalStateRevision: stored.revision,
          throughHistorySeq: 1,
          lastEventSeq: 2,
        }),
      )()?.events,
    ).toEqual({ contiguousThroughSeq: 0, receivedThroughSeq: 2 });
  });

  it('sweeps old terminal reservations after restart without discarding the new active session', () => {
    const f = fixture();
    const utterance = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'old',
    };
    f.history.transcript(f.authority, utterance);
    f.sessions.recover();
    const started = f.sessions.start({ voiceChatRef: f.ref, startId: randomUUID(), surfaceId: 'surface-new' });
    if (started.kind !== 'assigned') throw new Error('Expected new assignment');
    const authority = f.sessions.binding(started.status.session);
    f.sessions.ready(authority);
    f.history.transcript(authority, { ...utterance, utteranceId: randomUUID(), text: 'new' });
    expect(f.history.discardTerminalReservations()).toBe(1);
    expect(f.history.read(f.ref).entries.map((entry) => entry.state)).toEqual(['discarded', 'reserved']);
    expect(() => f.state.save(authority, checkpoint(2))).toThrow(/HISTORY_INCOMPLETE/);
    expect(f.state.save(authority, checkpoint(1)).throughHistorySeq).toBe(1);
  });
});
