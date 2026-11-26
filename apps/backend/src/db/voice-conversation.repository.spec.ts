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
afterEach(async () => {
  for (const database of databases.splice(0)) await database.onApplicationShutdown();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('visible voice history source', () => {
  it('reads the reserved head as local metadata including a hidden open transcript position', async () => {
    const f = await fixture();
    await f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'visible first' });
    await f.history.transcript(f.authority, {
      utteranceId: randomUUID(),
      revision: 1,
      role: 'assistant',
      phase: 'partial',
      text: 'hidden second',
    });
    expect(await f.history.head(f.ref)).toBe(2);
    await expect(async () => await f.history.head({ ...f.ref, instanceId: randomUUID() })).rejects.toThrow();
  });

  function reader(f: Awaited<ReturnType<typeof fixture>>) {
    const source = new VoiceHistorySource(f.history);
    const snapshots = new HistorySnapshots(new HistoryCursorStore(Buffer.alloc(32, 7)), () => ({
      patterns: [{ kind: 'custom', pattern: /custom secret/g, noTail: true }],
      identity: 'policy-1',
    }));
    const access = {
      authorize: () => ({ principalId: 'principal', connectionId: 'connection', ownerInstanceId: f.ref.instanceId }),
    };
    const open = async (cursor?: string) =>
      await snapshots.open(access, source, { type: 'voice', ...f.ref }, 'getChatHistory', { kind: 'all' }, cursor);
    return { source, snapshots, open };
  }

  it('redacts only safe visible rows and keeps appended later finalizations outside a frozen prefix stable', async () => {
    const f = await fixture();
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
    await f.inputs.submit(f.authority, { inputId: randomUUID(), text: `custom secret ${secret}` });
    await f.state.save(f.authority, { ...checkpoint(1), state: { operationalOnly: 'never in history' } });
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
    await f.history.transcript(f.authority, later);
    await f.history.transcript(f.authority, { ...later, revision: 2, phase: 'final', text: 'later final' });
    const resumed = await r.open(cursor);
    expect(resumed.items).toEqual(first.items);
    expect(resumed.snapshotId).toBe(first.snapshotId);
  });

  it('invalidates a frozen prefix when an included reservation finalizes or a handoff status changes', async () => {
    const f = await fixture();
    const partial = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'not visible',
    };
    await f.history.transcript(f.authority, partial);
    await f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'visible after reservation' });
    const r = reader(f);
    const prior = await r.open();
    expect(prior.entries).toHaveLength(2);
    expect(prior.items).toHaveLength(1);
    const cursor = await r.snapshots.finish(prior, { offset: 0 });
    await f.history.transcript(f.authority, { ...partial, revision: 2, phase: 'final', text: 'late final' });
    await expect(r.open(cursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    const request = {
      text: 'handoff',
      handoff: {
        version: 2,
        requestId: randomUUID(),
        threadRef: { instanceId: f.ref.instanceId, threadId: 'work' },
        status: 'queued',
      },
    };
    await f.database.durable(
      async () =>
        await f.database.db
          .transaction(async () => await f.history.appendHandoff(f.database.db, f.authority, request))
          .immediate(),
    );
    const withHandoff = await r.open();
    const handoffCursor = await r.snapshots.finish(withHandoff, { offset: 0 });
    await f.database.durable(
      async () =>
        await f.database.db
          .transaction(
            async () =>
              await f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'submitted'),
          )
          .immediate(),
    );
    await expect(r.open(handoffCursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
  });

  it('rechecks captured row revisions after projection and rejects a different owner before reading', async () => {
    const f = await fixture();
    const partial = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'transient',
    };
    await f.history.transcript(f.authority, partial);
    const r = reader(f);
    const project = r.source.project.bind(r.source);
    r.source.project = async (entries, patterns, budget) => {
      await f.history.transcript(f.authority, { ...partial, phase: 'final', text: 'changed during projection' });
      return await project(entries, patterns, budget);
    };
    await expect(r.open()).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    await expect(
      r.source.read({ type: 'voice', ...f.ref, instanceId: randomUUID() }, new HistoryBudget()),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('keeps the backend responsive under a configured pathological regex and reuses the query deadline', async () => {
    const f = await fixture();
    await f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'a'.repeat(26) });
    const source = new VoiceHistorySource(f.history);
    const budget = new HistoryBudget(500);
    const branch = await source.read({ type: 'voice', ...f.ref }, budget);
    const projection = source.project(branch.entries, [{ kind: 'configured', pattern: /(a+)+b/g }], budget);
    const rejected = expect(projection).rejects.toMatchObject({ code: 'HISTORY_LIMIT_EXCEEDED' });
    const heartbeat = new Promise((resolve) => setImmediate(() => resolve('responsive')));
    expect(await Promise.race([heartbeat, await projection.catch(() => 'expired')])).toBe('responsive');
    await rejected;
    await expect(source.project(branch.entries, [], new HistoryBudget())).resolves.toHaveLength(1);
  });

  it('invalidates the prefix revision even when later delivery updates restore the same visible status', async () => {
    const f = await fixture();
    const request = {
      text: 'handoff',
      handoff: {
        version: 2,
        requestId: randomUUID(),
        threadRef: { instanceId: f.ref.instanceId, threadId: 'work' },
        status: 'queued',
      },
    };
    await f.database.durable(
      async () =>
        await f.database.db
          .transaction(async () => await f.history.appendHandoff(f.database.db, f.authority, request))
          .immediate(),
    );
    const r = reader(f);
    const prior = await r.open();
    const cursor = await r.snapshots.finish(prior, { offset: 0 });
    await f.database.durable(
      async () =>
        await f.database.db
          .transaction(async () => {
            await f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'unknown');
            await f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 1, 'queued');
          })
          .immediate(),
    );
    await expect(r.open(cursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
  });

  it('invalidates an invisible reservation discard and fails closed on an invalid source revision', async () => {
    const f = await fixture();
    await f.history.transcript(f.authority, {
      role: 'assistant',
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial',
      text: 'partial only',
    });
    await f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'visible' });
    const r = reader(f);
    const prior = await r.open();
    const cursor = await r.snapshots.finish(prior, { offset: 0 });
    await f.sessions.recover();
    await f.history.discardTerminalReservations();
    expect((await f.history.read(f.ref)).entries.filter((entry) => entry.item).map((entry) => entry.item)).toEqual(
      prior.items,
    );
    await expect(r.open(cursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    r.source.revision = () => Number.NaN;
    await expect(r.open()).rejects.toMatchObject({ code: 'HISTORY_CORRUPT' });
  });
});

async function fixture(_key?: string, ready = true) {
  const dir = mkdtempSync(join(tmpdir(), 'pk-conversation-'));
  directories.push(dir);
  let now = 1_000_000;
  const clock = { now: () => now };
  async function open() {
    const database = await DatabaseService.create({ dataDir: dir });
    databases.push(database);
    const guard = new VoiceSessionWriteGuard(database, clock);
    const history = new VoiceHistoryRepository(database, guard);
    const inputs = new VoiceInputRepository(database, guard, history);
    const state = new VoiceStateRepository(database, guard, history);
    const receipts = new VoiceConversationReceiptRepository(database, guard, history);
    const sessions = new VoiceSessionRepository(database, guard, receipts);
    return { database, guard, history, inputs, state, receipts, sessions };
  }
  const db = await open();
  const ref = { instanceId: new InstanceRepository(db.database).instanceId, voiceChatId: randomUUID() };
  await db.database.db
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
  const start = await db.sessions.start({ voiceChatRef: ref, startId: randomUUID(), surfaceId: 'surface-a' });
  if (start.kind !== 'assigned') throw new Error('Expected assignment');
  const authority = await db.sessions.binding(start.status.session);
  if (ready) await db.sessions.ready(authority);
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

it.each(['pluginReady', 'pluginFailed'] as const)(
  'commits %s transition and lifecycle receipt atomically',
  async (type) => {
    const f = await fixture(undefined, false);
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
    await f.receipts.observe(f.authority, event);
    await f.database.db.exec(
      "CREATE TRIGGER fail_lifecycle BEFORE UPDATE ON voice_received_events BEGIN SELECT RAISE(ABORT, 'completion failed'); END",
    );
    await expect(async () => await f.sessions.lifecycle(f.authority, event)).rejects.toThrow(/completion failed/);
    expect((await f.sessions.status(f.ref))?.state).toBe('starting');
    expect(await f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 0 });
    await f.database.db.exec('DROP TRIGGER fail_lifecycle');
    expect((await f.sessions.lifecycle(f.authority, event)).state).toBe(
      type === 'pluginReady' ? 'connected' : 'ending',
    );
    expect(await f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 1 });
  },
);

it('retains the actual deadline transition when rejecting a late ready event', async () => {
  const f = await fixture(undefined, false);
  const event = {
    v: 1 as const,
    eventId: randomUUID(),
    session: f.authority.session,
    seq: 1,
    type: 'pluginReady' as const,
    payload: { throughHistorySeq: 0 },
  };
  await f.receipts.observe(f.authority, event);
  f.advance(20_000);
  await expect(async () => await f.sessions.lifecycle(f.authority, event)).rejects.toThrow(/inactive/);
  expect((await f.sessions.status(f.ref))?.state).toBe('ending');
  expect(await f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 0 });
});

describe('confirmed voice conversation storage', () => {
  it('stores exact typed text once, reconciles explicit echoes, and fences ambiguous adapter attempts', async () => {
    const f = await fixture();
    const input = { inputId: randomUUID(), text: '  exact input\n' };
    const stored = await f.inputs.submit(f.authority, input);
    expect(stored.inputStatus).toBe('stored');
    expect(await f.inputs.submit(f.authority, input)).toEqual(stored);
    await expect(async () => await f.inputs.submit(f.authority, { ...input, text: 'changed' })).rejects.toThrow(
      /ID_CONFLICT/,
    );
    const echo = await f.history.transcript(f.authority, {
      role: 'user',
      inputId: input.inputId,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'final',
      text: 'normalized echo',
    });
    expect(echo.messageId).toBe(stored.messageId);
    expect(
      (await f.history.read(f.ref)).entries.filter((entry) => entry.item).map((entry) => entry.item?.text),
    ).toEqual([input.text]);
    const second = await f.inputs.submit(f.authority, { ...input, inputId: randomUUID() });
    expect(second.messageId).not.toBe(stored.messageId);
    await expect(
      async () =>
        await f.history.transcript(f.authority, {
          role: 'user',
          inputId: randomUUID(),
          utteranceId: randomUUID(),
          revision: 1,
          phase: 'final',
          text: input.text,
        }),
    ).rejects.toThrow(/INPUT_NOT_FOUND/);
    expect((await f.history.read(f.ref)).entries).toHaveLength(2);
    expect(await f.inputs.claimApplication(f.authority, input.inputId)).toEqual({
      claimed: true,
      ...stored,
      inputStatus: 'unknown',
    });
    expect((await f.inputs.claimApplication(f.authority, input.inputId)).claimed).toBe(false);
    await f.database.onApplicationShutdown();
    const reopened = await f.open();
    expect((await reopened.inputs.submit(f.authority, input)).inputStatus).toBe('unknown');
    expect((await reopened.inputs.claimApplication(f.authority, input.inputId)).claimed).toBe(false);
    await expect(
      async () => await reopened.inputs.applied(f.authority, { inputId: input.inputId, messageId: 'wrong' }),
    ).rejects.toThrow(/ID_CONFLICT/);
    expect(
      (await reopened.inputs.applied(f.authority, { inputId: stored.inputId, messageId: stored.messageId }))
        .inputStatus,
    ).toBe('applied');
  });

  it('preserves reserved order and late finals across a checkpoint and encrypted reopen', async () => {
    const f = await fixture('a'.repeat(64));
    const first = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'transient secret',
    };
    const reservation = await f.history.transcript(f.authority, first);
    const later = await f.history.transcript(f.authority, {
      ...first,
      utteranceId: randomUUID(),
      phase: 'final',
      text: 'second',
    });
    await expect(async () => await f.state.save(f.authority, checkpoint(later.historySeq))).rejects.toThrow(
      /HISTORY_INCOMPLETE/,
    );
    const request = { ...checkpoint(0), state: { includedMessageIds: [later.messageId] } };
    const saved = await f.state.save(f.authority, request);
    expect(saved.throughHistorySeq).toBe(0);
    const final = { ...first, revision: 2, phase: 'final' as const, text: 'first' };
    expect(await f.history.transcript(f.authority, final)).toMatchObject({ ...reservation, revision: 2 });
    expect(await f.history.transcript(f.authority, final)).toMatchObject({ ...reservation, revision: 2 });
    await expect(async () => await f.history.transcript(f.authority, { ...final, text: 'correction' })).rejects.toThrow(
      /ID_CONFLICT/,
    );
    await f.database.onApplicationShutdown();
    const reopened = await f.open();
    expect((await reopened.history.read(f.ref)).entries.map((entry) => entry.item?.text)).toEqual(['first', 'second']);
    expect((await reopened.state.load(f.ref, f.authority, [1]))?.state).toEqual(request.state);
    expect(await reopened.state.save(f.authority, request)).toEqual(saved);
  });

  it('replays the exact committed checkpoint and rejects changed IDs, stale CAS and incompatible resume', async () => {
    const f = await fixture();
    const request = checkpoint();
    const receipt = await f.state.save(f.authority, request);
    expect(await f.state.save(f.authority, request)).toEqual(receipt);
    await expect(async () => await f.state.save(f.authority, { ...request, state: { changed: true } })).rejects.toThrow(
      /ID_CONFLICT/,
    );
    await expect(async () => await f.state.save(f.authority, checkpoint())).rejects.toThrow(/REVISION_CONFLICT/);
    await expect(async () => await f.state.load(f.ref, f.authority, [2])).rejects.toThrow(/STATE_INCOMPATIBLE/);
    await expect(
      async () => await f.state.load(f.ref, { ...f.authority, fixedConfigHash: 'f'.repeat(64) }, [1]),
    ).rejects.toThrow(/STATE_INCOMPATIBLE/);
  });

  it('rolls back checkpoint and input receipts on actual SQLite write failure', async () => {
    const f = await fixture();
    const first = await f.state.save(f.authority, checkpoint());
    await f.database.db.exec(
      "CREATE TRIGGER reject_state BEFORE INSERT ON voice_checkpoints BEGIN SELECT RAISE(ABORT, 'disk failure'); END",
    );
    await expect(async () => await f.state.save(f.authority, checkpoint(0, first.revision))).rejects.toThrow(
      /disk failure/,
    );
    expect((await f.state.load(f.ref, f.authority, [1]))?.revision).toBe(first.revision);
    await f.database.db.exec(
      "CREATE TRIGGER reject_input BEFORE INSERT ON voice_inputs BEGIN SELECT RAISE(ABORT, 'input disk failure'); END",
    );
    await expect(
      async () => await f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'lost' }),
    ).rejects.toThrow(/input disk failure/);
    expect((await f.history.read(f.ref)).entries).toEqual([]);
  });

  it('rejects malformed and oversized state/text before admitting a durable mutation', async () => {
    const f = await fixture();
    await expect(
      async () => await f.inputs.submit(f.authority, { inputId: randomUUID(), text: '😀'.repeat(16385) }),
    ).rejects.toThrow();
    expect((await f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'x'.repeat(65536) })).historySeq).toBe(1);
    for (const state of [{ data: 'x'.repeat(4 * 1024 * 1024) }, { data: Number.NaN }, { date: new Date() }]) {
      await expect(async () => await f.state.save(f.authority, { ...checkpoint(), state })).rejects.toThrow();
    }
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    await expect(async () => await f.state.save(f.authority, { ...checkpoint(), state: cyclic })).rejects.toThrow();
    expect(await f.state.load(f.ref, f.authority, [1])).toBeUndefined();
  });

  it('permits only previously admitted finals/checkpoints during ending and fences the replaced generation', async () => {
    const f = await fixture();
    const utterance = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'draft',
    };
    await f.history.transcript(f.authority, utterance);
    const request = checkpoint(1);
    await f.state.admit(f.authority, request.writeId);
    await f.sessions.end(f.authority.session, f.authority.surfaceId, { endId: randomUUID(), reason: 'hangup' });
    await expect(
      async () => await f.inputs.submit(f.authority, { inputId: randomUUID(), text: 'late' }),
    ).rejects.toThrow(/inactive/);
    await expect(
      async () => await f.history.transcript(f.authority, { ...utterance, utteranceId: randomUUID(), phase: 'final' }),
    ).rejects.toThrow();
    await f.history.transcript(f.authority, { ...utterance, revision: 2, phase: 'final', text: 'saved' });
    await f.state.save(f.authority, request);
    f.advance(10000);
    await f.sessions.maintain();
    await expect(
      async () => await f.history.transcript(f.authority, { ...utterance, revision: 2, phase: 'final', text: 'saved' }),
    ).rejects.toThrow();
  });

  it('requires actual event completion and rejects underclaimed tail proof', async () => {
    const f = await fixture();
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
    await f.receipts.observe(f.authority, first);
    await f.history.transcript(f.authority, first.payload, first);
    await f.receipts.observe(f.authority, tail);
    const saved = await f.state.save(f.authority, checkpoint(1));
    const endId = randomUUID();
    await f.sessions.end(f.authority.session, f.authority.surfaceId, { endId, reason: 'hangup' });
    expect(
      await f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 1,
      }),
    ).toEqual({ kind: 'pending' });
    expect(
      await f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 2,
      }),
    ).toEqual({ kind: 'pending' });
  });

  it('closes only abandoned reservation gaps on recovery while preserving pending event evidence', async () => {
    const f = await fixture();
    await f.history.transcript(f.authority, {
      role: 'assistant',
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial',
      text: 'never persisted',
    });
    await expect(async () => await f.history.discardClosedReservations(f.authority.session)).rejects.toThrow();
    await f.sessions.recover();
    expect(await f.history.discardClosedReservations(f.authority.session)).toBe(1);
    expect((await f.history.read(f.ref)).entries).toMatchObject([{ state: 'discarded' }]);
    expect((await f.history.read(f.ref)).entries[0].item).toBeUndefined();
  });

  it('confirms finish only from a checkpoint and the actual contiguous completed event/history heads', async () => {
    const f = await fixture();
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
    await f.receipts.observe(f.authority, event);
    await f.history.transcript(f.authority, payload, event);
    await f.receipts.observe(f.authority, event);
    await expect(
      async () => await f.receipts.observe(f.authority, { ...event, payload: { ...payload, text: 'changed' } }),
    ).rejects.toThrow(/ID_CONFLICT/);
    const saved = await f.state.save(f.authority, checkpoint(1));
    const endId = randomUUID();
    await f.sessions.end(f.authority.session, f.authority.surfaceId, { endId, reason: 'hangup' });
    expect(
      await f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 1,
      }),
    ).toEqual({ endId, outcome: 'saved', persistedStateRevision: 1, persistedHistorySeq: 1 });
    await f.database.onApplicationShutdown();
    const reopened = await f.open();
    expect(
      await reopened.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 1,
      }),
    ).toMatchObject({ outcome: 'saved' });
  });

  it('does not turn a missing event or failed final into saved after terminal reservation cleanup', async () => {
    const f = await fixture();
    const payload = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'private transient',
    };
    await f.history.transcript(f.authority, payload);
    const pending = {
      v: 1 as const,
      eventId: randomUUID(),
      session: f.authority.session,
      seq: 2,
      type: 'transcriptUpdated' as const,
      payload: { ...payload, phase: 'final' as const },
    };
    await f.receipts.observe(f.authority, pending);
    await f.database.db.exec(
      "CREATE TRIGGER reject_final BEFORE UPDATE OF item_json ON voice_history BEGIN SELECT RAISE(ABORT, 'final write failure'); END",
    );
    await expect(async () => await f.history.transcript(f.authority, pending.payload, pending)).rejects.toThrow(
      /final write failure/,
    );
    expect(await f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 0 });
    expect(JSON.stringify(await f.database.db.prepare('SELECT * FROM voice_history').all())).not.toContain(
      payload.text,
    );
    const saved = await f.state.save(f.authority, checkpoint());
    const endId = randomUUID();
    await f.sessions.end(f.authority.session, f.authority.surfaceId, { endId, reason: 'hangup' });
    expect(
      await f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 0,
        lastEventSeq: 2,
      }),
    ).toEqual({ kind: 'pending' });
    f.advance(10000);
    await f.sessions.maintain();
    await f.history.discardClosedReservations(f.authority.session);
    expect(await f.database.db.prepare('SELECT completed FROM voice_received_events').get()).toEqual({ completed: 0 });
    expect(
      await f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: saved.revision,
        throughHistorySeq: 1,
        lastEventSeq: 2,
      }),
    ).toMatchObject({ outcome: 'timedOut', persistedHistorySeq: 0 });
  });

  it('serializes checkpoint CAS across two actual database connections and preserves the winning state', async () => {
    const f = await fixture();
    const other = await f.open();
    const first = { ...checkpoint(), state: { winner: 1 } };
    const loser = { ...checkpoint(), state: { loser: 2 } };
    await f.state.save(f.authority, first);
    await expect(async () => await other.state.save(f.authority, loser)).rejects.toThrow(/REVISION_CONFLICT/);
    expect((await other.state.load(f.ref, f.authority, [1]))?.state).toEqual({ winner: 1 });
    expect(await other.state.save(f.authority, first)).toEqual(await f.state.save(f.authority, first));
  });

  it('keeps handoff acceptance and presentation atomic and revises only the existing row for ordinary delivery observations', async () => {
    const f = await fixture();
    const request = {
      text: 'Safe handoff description',
      handoff: {
        version: 2,
        requestId: randomUUID(),
        threadRef: { instanceId: f.ref.instanceId, threadId: 'work' },
        status: 'queued',
      },
    };
    const append = async () =>
      await f.database.durable(
        async () =>
          await f.database.db
            .transaction(async () => await f.history.appendHandoff(f.database.db, f.authority, request))
            .immediate(),
      );
    const stored = await append();
    expect(await append()).toEqual(stored);
    const before = (await f.history.read(f.ref)).entries[0];
    await expect(
      async () =>
        await f.database.durable(
          async () =>
            await f.database.db
              .transaction(async () => {
                await f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'submitted');
                throw new Error('ledger failed');
              })
              .immediate(),
        ),
    ).rejects.toThrow(/ledger failed/);
    expect((await f.history.read(f.ref)).entries[0]).toEqual(before);
    await f.sessions.recover();
    await f.database.durable(
      async () =>
        await f.database.db
          .transaction(
            async () =>
              await f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'submitted'),
          )
          .immediate(),
    );
    expect((await f.history.read(f.ref)).entries).toMatchObject([
      { id: stored.messageId, revision: 1, item: { handoff: { status: 'submitted' } } },
    ]);
    await expect(
      async () =>
        await f.database.durable(
          async () =>
            await f.database.db
              .transaction(
                async () =>
                  await f.history.updateHandoffStatus(f.database.db, f.ref, request.handoff.requestId, 0, 'failed'),
              )
              .immediate(),
        ),
    ).rejects.toThrow(/REVISION_CONFLICT/);
  });

  it('keeps higher partial revisions only in transient display and never revives a finalized transcript', async () => {
    const f = await fixture();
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
    await service.acceptRecordEvent(f.authority, make(1, 2, 'transient higher'));
    await service.acceptRecordEvent(f.authority, make(2, 2, 'same revision changed'));
    await service.acceptRecordEvent(f.authority, make(3, 1, 'transient older'));
    expect(service.partial(f.authority.session.sessionId, utteranceId)?.text).toBe('transient higher');
    expect(JSON.stringify(await f.database.db.prepare('SELECT * FROM voice_utterances').all())).not.toContain(
      'transient',
    );
    await expect(
      async () => await service.acceptRecordEvent(f.authority, make(4, 1, 'old final', 'final')),
    ).rejects.toThrow(/ID_CONFLICT/);
    await service.acceptRecordEvent(f.authority, make(5, 3, 'confirmed', 'final'));
    expect(service.partial(f.authority.session.sessionId, utteranceId)).toBeUndefined();
    await expect(async () => await service.acceptRecordEvent(f.authority, make(6, 4, 'late partial'))).rejects.toThrow(
      /ID_CONFLICT/,
    );
    expect((await f.history.read(f.ref)).entries[0].item?.text).toBe('confirmed');
  });

  it('accepts the exact four MiB opaque JSON boundary and rejects one more byte and deep or accessor objects', async () => {
    const f = await fixture();
    const state = { data: 'x'.repeat(4 * 1024 * 1024 - 11) };
    expect(Buffer.byteLength(JSON.stringify(state))).toBe(4 * 1024 * 1024);
    expect((await f.state.save(f.authority, { ...checkpoint(), state })).revision).toBe(1);
    await expect(
      async () => await f.state.save(f.authority, { ...checkpoint(0, 1), state: { data: state.data + 'x' } }),
    ).rejects.toThrow();
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 65; i++) deep = { child: deep };
    await expect(async () => await f.state.save(f.authority, { ...checkpoint(0, 1), state: deep })).rejects.toThrow();
    let getterCalled = false;
    const accessor = Object.defineProperty({}, 'value', {
      enumerable: true,
      get: () => {
        getterCalled = true;
        return 'hidden';
      },
    });
    await expect(
      async () => await f.state.save(f.authority, { ...checkpoint(0, 1), state: accessor }),
    ).rejects.toThrow();
    expect(getterCalled).toBe(false);
  });

  it('rolls back admission and application claims and rejects stale surface/config/generation writes', async () => {
    const f = await fixture();
    const input = { inputId: randomUUID(), text: 'one' };
    await f.inputs.submit(f.authority, input);
    await f.database.db.exec(
      "CREATE TRIGGER reject_claim BEFORE UPDATE ON voice_inputs BEGIN SELECT RAISE(ABORT, 'claim failure'); END",
    );
    await expect(async () => await f.inputs.claimApplication(f.authority, input.inputId)).rejects.toThrow(
      /claim failure/,
    );
    expect((await f.inputs.submit(f.authority, input)).inputStatus).toBe('stored');
    await f.database.db.exec('DROP TRIGGER reject_claim');
    const update = { role: 'assistant', utteranceId: randomUUID(), revision: 1, phase: 'final', text: 'blocked' };
    await f.database.db.exec(
      "CREATE TRIGGER reject_history BEFORE INSERT ON voice_history BEGIN SELECT RAISE(ABORT, 'history failure'); END",
    );
    await expect(async () => await f.history.transcript(f.authority, update)).rejects.toThrow(/history failure/);
    expect(
      await f.database.db
        .prepare('SELECT 1 FROM voice_session_admissions WHERE operation_id = ?')
        .get(update.utteranceId),
    ).toBeUndefined();
    for (const authority of [
      { ...f.authority, surfaceId: 'other' },
      { ...f.authority, pluginId: 'different' },
      { ...f.authority, fixedConfigHash: 'f'.repeat(64) },
      { ...f.authority, session: { ...f.authority.session, generation: f.authority.session.generation + 1 } },
    ]) {
      await expect(async () => await f.state.save(authority, checkpoint())).rejects.toThrow(/stale/);
      await expect(async () => await f.inputs.claimApplication(authority, input.inputId)).rejects.toThrow(/stale/);
      await expect(async () => await f.history.transcript(authority, update)).rejects.toThrow(/stale/);
    }
  });

  it('keeps a completed event after a missing sequence pending and never invents a missing checkpoint receipt', async () => {
    const f = await fixture();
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
    await f.receipts.observe(f.authority, event);
    await f.history.transcript(f.authority, event.payload, event);
    const endId = randomUUID();
    const request = checkpoint(1);
    await f.state.admit(f.authority, request.writeId);
    await f.sessions.end(f.authority.session, f.authority.surfaceId, { endId, reason: 'hangup' });
    expect(
      await f.sessions.finish(f.authority, { endId, finalStateRevision: 0, throughHistorySeq: 1, lastEventSeq: 2 }),
    ).toEqual({ kind: 'pending' });
    const stored = await f.state.save(f.authority, request);
    expect(
      await f.sessions.finish(f.authority, {
        endId,
        finalStateRevision: stored.revision,
        throughHistorySeq: 1,
        lastEventSeq: 2,
      }),
    ).toEqual({ kind: 'pending' });
    expect(
      (
        await f.database.db.transaction(
          async () =>
            await f.receipts.finishReceipt(f.database.db, f.authority.session, {
              endId,
              finalStateRevision: stored.revision,
              throughHistorySeq: 1,
              lastEventSeq: 2,
            }),
        )()
      )?.events,
    ).toEqual({ contiguousThroughSeq: 0, receivedThroughSeq: 2 });
  });

  it('sweeps old terminal reservations after restart without discarding the new active session', async () => {
    const f = await fixture();
    const utterance = {
      role: 'assistant' as const,
      utteranceId: randomUUID(),
      revision: 1,
      phase: 'partial' as const,
      text: 'old',
    };
    await f.history.transcript(f.authority, utterance);
    await f.sessions.recover();
    const started = await f.sessions.start({ voiceChatRef: f.ref, startId: randomUUID(), surfaceId: 'surface-new' });
    if (started.kind !== 'assigned') throw new Error('Expected new assignment');
    const authority = await f.sessions.binding(started.status.session);
    await f.sessions.ready(authority);
    await f.history.transcript(authority, { ...utterance, utteranceId: randomUUID(), text: 'new' });
    expect(await f.history.discardTerminalReservations()).toBe(1);
    expect((await f.history.read(f.ref)).entries.map((entry) => entry.state)).toEqual(['discarded', 'reserved']);
    await expect(async () => await f.state.save(authority, checkpoint(2))).rejects.toThrow(/HISTORY_INCOMPLETE/);
    expect((await f.state.save(authority, checkpoint(1))).throughHistorySeq).toBe(1);
  });
});
