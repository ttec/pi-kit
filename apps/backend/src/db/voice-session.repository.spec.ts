import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseService } from './database.service';
import { InstanceRepository } from './instance.repository';
import { VoiceSessionRepository } from './voice-session.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';
import { SqlReceiptFixture } from './voice-session-receipts.fixture';
import type { VoiceSessionWriteGuardRequest } from '@pi-kit/protocol';
import { VoiceSessionService } from '../voice/voice-session.service';

const directories: string[] = [];
const databases: DatabaseService[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.onApplicationShutdown();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pk-voice-session-'));
  directories.push(dir);
  let now = 1_000_000;
  const clock = { now: () => now };
  const database = new DatabaseService({ dataDir: dir });
  databases.push(database);
  const instanceId = new InstanceRepository(database).instanceId;
  const guard = new VoiceSessionWriteGuard(database, clock);
  const receipts = new SqlReceiptFixture(database);
  const repository = new VoiceSessionRepository(database, guard, receipts);
  const chat = () => {
    const voiceChatId = randomUUID();
    database.db
      .prepare(`INSERT INTO voice_chats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        voiceChatId,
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
    return { instanceId, voiceChatId };
  };
  const voiceChatRef = chat();
  const request = (surfaceId = 'surface-a') => ({ voiceChatRef, startId: randomUUID(), surfaceId });
  return {
    database,
    dir,
    clock,
    guard,
    receipts,
    repository,
    chat,
    request,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('durable voice ownership', () => {
  it('rejects gated overlap with an unresolved legacy surface reservation without stranding its assignment', () => {
    const f = fixture();
    const outgoing = start(f);
    const legacy = f.request('surface-s');
    const challenge = conflict(f, legacy);
    expect(f.repository.start({ ...legacy, takeover: { token: challenge.takeover.token } }).kind).toBe('reserved');
    f.advance(9000);
    const gated = { ...f.request('surface-s'), voiceChatRef: f.chat() };
    expect(f.repository.prepareSurfaceStart(gated)).toEqual({ kind: 'replay', result: { kind: 'pending' } });
    expect(f.repository.status(gated.voiceChatRef)).toBeUndefined();
    f.advance(1000);
    f.repository.maintain();
    const assigned = f.repository.start(legacy);
    expect(assigned).toMatchObject({ kind: 'assigned', status: { state: 'starting' } });
    if (assigned.kind !== 'assigned') throw new Error('Expected the legacy replacement');
    expect(assigned.status.session.generation).toBe(outgoing.authority.session.generation + 1);
    expect(f.repository.start(legacy)).toEqual(assigned);
  });

  it('holds an assigned surface through durable launch acknowledgement and preserves completed replay', () => {
    const f = fixture();
    const request = f.request();
    const prepared = f.repository.prepareSurfaceStart(request);
    if (prepared.kind !== 'prepared') throw new Error('Expected held admission');
    const other = { ...f.request(), voiceChatRef: f.chat() };
    expect(f.repository.start(other)).toEqual({ kind: 'pending' });
    const assigned = f.repository.releaseSurfaceStart(prepared.admission);
    expect(assigned.kind).toBe('assigned');
    expect(f.repository.start(other)).toEqual({ kind: 'pending' });
    expect(f.repository.prepareSurfaceStart(other)).toEqual({ kind: 'replay', result: { kind: 'pending' } });
    expect(f.repository.start(request)).toEqual(assigned);
    f.repository.completeSurfaceStart(prepared.admission);
    const row = f.database.db
      .prepare('SELECT record_json FROM voice_session_starts WHERE start_id = ?')
      .get(request.startId) as { record_json: string };
    expect(JSON.parse(row.record_json)).not.toHaveProperty('surfaceAdmission');
    expect(f.repository.start(other).kind).toBe('assigned');
    expect(f.repository.start(request)).toEqual(assigned);
    expect(() => f.repository.completeSurfaceStart(prepared.admission)).toThrow();
  });

  it('does not acknowledge a gate before assignment', () => {
    const f = fixture();
    const prepared = f.repository.prepareSurfaceStart(f.request());
    if (prepared.kind !== 'prepared') throw new Error('Expected held admission');
    expect(() => f.repository.completeSurfaceStart(prepared.admission)).toThrow();
    expect(f.repository.start({ ...f.request(), voiceChatRef: f.chat() })).toEqual({ kind: 'pending' });
  });

  it.each(['abandon', 'expire', 'recover'] as const)(
    'clears an assigned but unacknowledged gate on %s without reviving it',
    (action) => {
      const f = fixture();
      const request = f.request();
      const prepared = f.repository.prepareSurfaceStart(request);
      if (prepared.kind !== 'prepared') throw new Error('Expected held admission');
      const assigned = f.repository.releaseSurfaceStart(prepared.admission);
      if (assigned.kind !== 'assigned') throw new Error('Expected assignment');
      if (action === 'abandon') f.repository.abandonSurfaceStart(prepared.admission);
      else if (action === 'expire') {
        f.advance(5000);
        f.repository.maintain();
      } else f.repository.recover();
      const row = f.database.db
        .prepare('SELECT record_json FROM voice_session_starts WHERE start_id = ?')
        .get(request.startId) as { record_json: string };
      expect(JSON.parse(row.record_json).abandoned).toBe(true);
      expect(f.repository.snapshot(assigned.status.session).status.state).toBe(
        action === 'recover' ? 'failed' : 'ending',
      );
      const other = { ...f.request(), voiceChatRef: f.chat() };
      expect(f.repository.start(other).kind).toBe('assigned');
      if (action === 'recover') expect(() => f.repository.releaseSurfaceStart(prepared.admission)).toThrow();
      else {
        expect(f.repository.releaseSurfaceStart(prepared.admission)).toEqual({ kind: 'pending' });
        f.repository.completeSurfaceStart(prepared.admission);
      }
      expect(f.repository.start(request)).toMatchObject({
        kind: 'assigned',
        status: { session: assigned.status.session },
      });
    },
  );

  it('keeps the assigned hold and capability when durable launch acknowledgement fails', () => {
    const f = fixture();
    const request = f.request();
    const prepared = f.repository.prepareSurfaceStart(request);
    if (prepared.kind !== 'prepared') throw new Error('Expected held admission');
    const assigned = f.repository.releaseSurfaceStart(prepared.admission);
    f.database.db.exec(`CREATE TRIGGER reject_launch_ack BEFORE UPDATE ON voice_session_starts
      WHEN json_extract(OLD.record_json, '$.surfaceAdmission') IS NOT NULL
       AND json_extract(NEW.record_json, '$.surfaceAdmission') IS NULL
      BEGIN SELECT RAISE(ABORT, 'injected launch acknowledgement failure'); END`);
    expect(() => f.repository.completeSurfaceStart(prepared.admission)).toThrow(
      'injected launch acknowledgement failure',
    );
    expect(f.repository.start({ ...f.request(), voiceChatRef: f.chat() })).toEqual({ kind: 'pending' });
    expect(f.repository.releaseSurfaceStart(prepared.admission)).toEqual(assigned);
    f.database.db.exec('DROP TRIGGER reject_launch_ack');
    f.repository.completeSurfaceStart(prepared.admission);
    expect(f.repository.start(request)).toEqual(assigned);
  });

  it('holds prospective ownership until its exact predecessor ends and rejects copied or foreign admission authority', () => {
    const f = fixture();
    const a = start(f);
    const request = { ...f.request(), voiceChatRef: f.chat() };
    const prepared = f.repository.prepareSurfaceStart(request, a.authority);
    if (prepared.kind !== 'prepared') throw new Error('Expected a held admission');
    expect(f.repository.status(request.voiceChatRef)).toBeUndefined();
    expect(f.repository.start({ ...request, startId: randomUUID(), surfaceId: 'rival' })).toEqual({ kind: 'pending' });
    expect(f.repository.start({ ...request, startId: randomUUID(), voiceChatRef: f.chat() })).toEqual({
      kind: 'pending',
    });
    expect(f.repository.releaseSurfaceStart(prepared.admission)).toEqual({ kind: 'pending' });
    expect(() => f.repository.releaseSurfaceStart({ ...prepared.admission })).toThrow();
    const otherRepository = new VoiceSessionRepository(f.database, f.guard, f.receipts);
    expect(() => otherRepository.releaseSurfaceStart(prepared.admission)).toThrow();
    f.repository.end(a.authority.session, a.authority.surfaceId, { endId: randomUUID(), reason: 'chatSwitch' });
    f.advance(10_000);
    f.repository.maintain();
    const result = f.repository.releaseSurfaceStart(prepared.admission);
    expect(result.kind).toBe('assigned');
    if (result.kind !== 'assigned') throw new Error('Expected assignment after predecessor');
    expect(f.repository.snapshot(result.status.session).startDeadline).toBe(f.clock.now() + 20_000);
    f.repository.completeSurfaceStart(prepared.admission);
    expect(() => f.repository.releaseSurfaceStart(prepared.admission)).toThrow();
  });

  it('does not assign a gated takeover on outgoing close and abandons it without revival at expiry', () => {
    const f = fixture();
    const a = start(f);
    const request = f.request('surface-b');
    const challenge = conflict(f, request);
    const prepared = f.repository.prepareSurfaceStart({ ...request, takeover: { token: challenge.takeover.token } });
    if (prepared.kind !== 'prepared') throw new Error('Expected held takeover');
    expect(f.repository.releaseSurfaceStart(prepared.admission).kind).toBe('reserved');
    f.advance(10_000);
    f.repository.maintain();
    expect(f.repository.status(request.voiceChatRef)?.session).toEqual(a.authority.session);
    expect(f.repository.status(request.voiceChatRef)?.state).toBe('ended');
    expect(f.repository.start(request)).toEqual({ kind: 'pending' });
    f.advance(5000);
    expect(f.repository.releaseSurfaceStart(prepared.admission)).toEqual({ kind: 'pending' });
    f.repository.abandonSurfaceStart(prepared.admission);
    f.repository.abandonSurfaceStart(prepared.admission);
    expect(f.repository.snapshot(a.authority.session).replacementStartId).toBeUndefined();
    expect(f.repository.start(request)).toEqual({ kind: 'pending' });
    const replacement = f.repository.start({ ...request, startId: randomUUID() });
    expect(replacement.kind).toBe('assigned');
    expect(f.repository.releaseSurfaceStart(prepared.admission)).toEqual({ kind: 'pending' });
  });

  it('abandons held starts before restart recovery while retaining legacy journal replay semantics', () => {
    const f = fixture();
    const legacyRequest = f.request();
    const legacy = f.repository.start(legacyRequest);
    if (legacy.kind !== 'assigned') throw new Error('Expected legacy assignment');
    const heldRequest = { ...f.request(), voiceChatRef: f.chat() };
    const held = f.repository.prepareSurfaceStart(heldRequest, f.repository.binding(legacy.status.session));
    if (held.kind !== 'prepared') throw new Error('Expected held start');
    const restored = new VoiceSessionRepository(f.database, f.guard, f.receipts);
    restored.recover();
    expect(restored.status(heldRequest.voiceChatRef)).toBeUndefined();
    expect(restored.start(heldRequest)).toEqual({ kind: 'pending' });
    expect(restored.start(legacyRequest)).toMatchObject({ kind: 'assigned', status: { state: 'failed' } });
    expect(() => restored.releaseSurfaceStart(held.admission)).toThrow();
    expect(restored.start({ ...heldRequest, startId: randomUUID() }).kind).toBe('assigned');
  });

  it('serializes starts and confirmations and gives the reserved successor a fresh starting window', async () => {
    const f = fixture();
    const requests = [f.request(), f.request('surface-b')];
    const [first, second] = await Promise.all(requests.map(async (request) => f.repository.start(request)));
    expect(first.kind).toBe('assigned');
    expect(second.kind).toBe('conflict');
    if (first.kind !== 'assigned' || second.kind !== 'conflict' || !second.takeover)
      throw new Error('Expected conflict');
    const otherRequest = f.request('surface-c');
    const other = f.repository.start(otherRequest);
    if (other.kind !== 'conflict' || !other.takeover) throw new Error('Expected another challenge');
    const [reserved, loser] = await Promise.all(
      [
        { ...requests[1], takeover: { token: second.takeover.token } },
        { ...otherRequest, takeover: { token: other.takeover.token } },
      ].map(async (request) => f.repository.start(request)),
    );
    expect(reserved.kind).toBe('reserved');
    expect(f.repository.status(first.status.session.voiceChatRef)?.state).toBe('ending');
    expect(loser.kind).toBe('conflict');
    f.advance(10_000);
    f.repository.maintain();
    const replay = f.repository.start(requests[1]);
    expect(replay.kind).toBe('assigned');
    if (replay.kind !== 'assigned') throw new Error('Expected successor');
    expect(replay.status.session.generation).toBe(first.status.session.generation + 1);
    f.advance(19_999);
    f.repository.maintain();
    expect(f.repository.status(requests[1].voiceChatRef)?.state).toBe('starting');
  });

  it('keeps heartbeat revisions stable but invalidates a challenge after a real status change', () => {
    const f = fixture();
    const a = start(f);
    const request = f.request('surface-b');
    const challenge = conflict(f, request);
    f.repository.ready(a.authority);
    const current = f.repository.status(request.voiceChatRef);
    expect(f.repository.start({ ...request, takeover: { token: challenge.takeover.token } })).toEqual({
      kind: 'conflict',
      status: current,
    });
    const fresh = conflict(f, request);
    f.advance(5_000);
    expect(f.repository.heartbeat(a.authority)).toEqual(current);
    expect(f.repository.start({ ...request, takeover: { token: fresh.takeover.token } }).kind).toBe('reserved');
  });

  it('expires challenges at 30 seconds and binds them to chat, surface, start and generation', () => {
    const f = fixture();
    const a = start(f, true);
    const request = f.request('surface-b');
    const challenge = conflict(f, request);
    for (const modified of [
      { ...request, startId: randomUUID() },
      { ...request, surfaceId: 'other' },
    ]) {
      expect(f.repository.start({ ...modified, takeover: { token: challenge.takeover.token } }).kind).toBe('conflict');
    }
    for (let i = 0; i < 3; i++) {
      f.advance(10_000);
      f.repository.heartbeat(a.authority);
    }
    expect(f.repository.start({ ...request, takeover: { token: challenge.takeover.token } })).toEqual({
      kind: 'conflict',
      status: a.connected,
    });
    expect(f.repository.status(request.voiceChatRef)).toEqual(a.connected);
  });

  it('replays assigned and reserved start IDs durably despite changed defaults, rejecting changed identity', () => {
    const f = fixture();
    const a = start(f, true);
    const request = f.request('surface-b');
    const challenge = conflict(f, request);
    const reserved = f.repository.start({ ...request, takeover: { token: challenge.takeover.token } });
    f.database.db
      .prepare('INSERT INTO settings VALUES (?, ?)')
      .run('voice-plugin-policy:test-plugin', '{"inactivitySeconds":300,"countdownSeconds":40}');
    f.database.db
      .prepare('UPDATE voice_chats SET mutable_config = ?, config_revision = 1 WHERE id = ?')
      .run('{"voice":"new"}', request.voiceChatRef.voiceChatId);
    expect(f.repository.start(request)).toEqual(reserved);
    expect(f.repository.start({ ...request, surfaceId: 'changed' })).toEqual({ kind: 'idConflict' });
    expect(f.repository.start({ ...request, voiceChatRef: f.chat() })).toEqual({ kind: 'idConflict' });
    const reopened = reopen(f);
    expect(reopened.repository.start(request)).toEqual(reserved);
    reopened.advance(10_000);
    reopened.repository.maintain();
    const replay = reopened.repository.start(request);
    if (replay.kind !== 'assigned') throw new Error('Expected assigned replay');
    expect(reopened.repository.snapshot(replay.status.session).policy.inactivitySeconds).toBe(120);
    expect(reopened.repository.snapshot(replay.status.session).config.configRevision).toBe(0);
    expect(reopened.repository.start(a.request).kind).toBe('assigned');
    expect(reopened.repository.snapshot(a.status.session).status.state).toBe('ended');
  });

  it('does not bind a conflicted start ID and keeps separate chats independent across connections', async () => {
    const f = fixture();
    start(f, true);
    const request = f.request('surface-b');
    conflict(f, request);
    expect(
      f.database.db.prepare('SELECT 1 FROM voice_session_starts WHERE start_id = ?').get(request.startId),
    ).toBeUndefined();
    const other = { ...request, voiceChatRef: f.chat() };
    expect(f.repository.start(other).kind).toBe('assigned');
    const secondDatabase = new DatabaseService({ dataDir: f.dir });
    databases.push(secondDatabase);
    const second = new VoiceSessionRepository(
      secondDatabase,
      new VoiceSessionWriteGuard(secondDatabase, f.clock),
      new SqlReceiptFixture(secondDatabase),
    );
    const results = await Promise.all(
      [f.repository, second].map(async (repository) => repository.start(f.request('surface-c'))),
    );
    expect(results.map((result) => result.kind)).toEqual(['conflict', 'conflict']);
  });

  it('serializes two database connections competing for an empty chat and the same takeover', async () => {
    const f = fixture();
    const secondDatabase = new DatabaseService({ dataDir: f.dir });
    databases.push(secondDatabase);
    const second = new VoiceSessionRepository(
      secondDatabase,
      new VoiceSessionWriteGuard(secondDatabase, f.clock),
      new SqlReceiptFixture(secondDatabase),
    );
    const requests = [f.request(), f.request('surface-b')];
    const results = await Promise.all(
      [f.repository, second].map(async (repository, index) => repository.start(requests[index])),
    );
    expect(results.map((result) => result.kind)).toEqual(['assigned', 'conflict']);
    const first = results[0];
    const otherRequest = f.request('surface-c');
    const b = conflict(f, requests[1]);
    const c = conflict(f, otherRequest);
    const confirmations = await Promise.all([
      Promise.resolve().then(() => second.start({ ...requests[1], takeover: { token: b.takeover.token } })),
      Promise.resolve().then(() => f.repository.start({ ...otherRequest, takeover: { token: c.takeover.token } })),
    ]);
    expect(confirmations.map((result) => result.kind)).toEqual(['reserved', 'conflict']);
    f.advance(10_000);
    second.maintain();
    const winner = f.repository.start(requests[1]);
    if (first.kind !== 'assigned' || winner.kind !== 'assigned') throw new Error('Expected assignments');
    expect(winner.status.session.generation).toBe(first.status.session.generation + 1);
    expect(second.start({ ...otherRequest, takeover: { token: c.takeover.token } })).toEqual({
      kind: 'conflict',
      status: winner.status,
    });
  });

  it('fixes the ending deadline and replays end after replacement without touching the new owner', () => {
    const f = fixture();
    const a = start(f, true);
    const end = { endId: randomUUID(), reason: 'hangup' as const };
    const first = f.repository.end(a.status.session, 'surface-a', end);
    f.advance(9_999);
    expect(f.repository.end(a.status.session, 'surface-a', end)).toEqual(first);
    expect(f.repository.end(a.status.session, 'surface-a', { ...end, reason: 'chatSwitch' })).toEqual({
      kind: 'idConflict',
    });
    expect(f.repository.end(a.status.session, 'surface-a', { ...end, endId: randomUUID() })).toEqual({
      kind: 'idConflict',
    });
    f.advance(1);
    f.repository.maintain();
    const terminal = f.repository.end(a.status.session, 'surface-a', end);
    expect('status' in terminal && terminal.status.state).toBe('ended');
    const b = start(f);
    expect(f.repository.end(a.status.session, 'surface-a', end)).toEqual(terminal);
    expect(f.repository.status(b.request.voiceChatRef)).toEqual(b.status);
  });

  it('reserves one successor during normal ending without replacing its end identity or deadline', () => {
    const f = fixture();
    const a = start(f, true);
    const end = { endId: randomUUID(), reason: 'hangup' as const };
    f.repository.end(a.status.session, 'surface-a', end);
    const original = f.repository.snapshot(a.status.session);
    const bRequest = f.request('surface-b');
    const cRequest = f.request('surface-c');
    const b = conflict(f, bRequest);
    const c = conflict(f, cRequest);
    f.advance(5_000);
    const reserved = f.repository.start({ ...bRequest, takeover: { token: b.takeover.token } });
    expect(reserved.kind).toBe('reserved');
    expect(f.repository.snapshot(a.status.session).end).toEqual(original.end);
    expect(f.repository.snapshot(a.status.session).status.statusRevision).toBe(original.status.statusRevision + 1);
    expect(f.repository.start({ ...cRequest, takeover: { token: c.takeover.token } }).kind).toBe('conflict');
    expect(f.repository.start(bRequest)).toEqual(reserved);
    f.advance(5_000);
    f.repository.maintain();
    const assigned = f.repository.start(bRequest);
    expect(assigned.kind).toBe('assigned');
    expect(f.repository.start({ ...cRequest, takeover: { token: c.takeover.token } })).toMatchObject({
      kind: 'conflict',
      status: { state: 'starting' },
    });
  });

  it('bounds startup and heartbeat loss, and late events cannot revive ownership', () => {
    const f = fixture();
    const a = start(f);
    f.advance(20_000);
    f.repository.maintain();
    expect(f.repository.status(a.request.voiceChatRef)?.state).toBe('ending');
    expect(() => f.repository.ready(a.authority)).toThrow();
    expect(f.repository.heartbeat(a.authority).state).toBe('ending');
    f.advance(10_000);
    f.repository.maintain();
    expect(f.repository.status(a.request.voiceChatRef)?.state).toBe('failed');
    const b = start(f, true);
    f.advance(19_999);
    f.repository.maintain();
    expect(f.repository.status(b.request.voiceChatRef)?.state).toBe('connected');
    f.advance(1);
    expect(f.repository.heartbeat(b.authority).state).toBe('ending');
    f.advance(10_000);
    f.repository.maintain();
    expect(f.repository.snapshot(b.status.session).finish?.outcome).toBe('timedOut');
    const c = start(f);
    expect(() => f.repository.heartbeat(b.authority)).toThrow();
    expect(() => f.repository.ready(a.authority)).toThrow();
    expect(f.repository.status(c.request.voiceChatRef)).toEqual(c.status);
  });

  it('commits startup expiry before rejecting late readiness and never extends a lost lease through failure', () => {
    const f = fixture();
    const a = start(f);
    f.advance(20_000);
    expect(() => f.repository.ready(a.authority)).toThrow();
    expect(f.repository.status(a.request.voiceChatRef)?.state).toBe('ending');
    f.advance(10_000);
    f.repository.maintain();
    const b = start(f, true);
    f.advance(25_000);
    expect(f.repository.fail(b.authority).state).toBe('ending');
    expect(f.repository.snapshot(b.status.session).end!.deadline - f.clock.now()).toBe(5_000);
    f.advance(5_000);
    f.repository.maintain();
    expect(f.repository.status(b.request.voiceChatRef)?.state).toBe('failed');
  });

  it('pins bounded flush and conversation policy at assignment and keeps control clocks separate', () => {
    const f = fixture();
    f.database.db.prepare('INSERT INTO settings VALUES (?, ?)').run('voice:endingSeconds', '1');
    const a = start(f, true);
    f.database.db.prepare('UPDATE settings SET value_json = ? WHERE key = ?').run('60', 'voice:endingSeconds');
    f.advance(5_000);
    f.repository.heartbeat(a.authority);
    expect(f.repository.snapshot(a.status.session).lastHeartbeatAt).toBe(f.clock.now());
    const end = f.repository.end(a.status.session, 'surface-a', { endId: randomUUID(), reason: 'hangup' });
    expect('endingDeadline' in end && Date.parse(end.endingDeadline) - f.clock.now()).toBe(1_000);
    f.advance(1_000);
    f.repository.maintain();
    const b = start(f);
    expect(f.repository.snapshot(b.status.session).policy.endingSeconds).toBe(60);
    f.database.db.prepare('UPDATE settings SET value_json = ? WHERE key = ?').run('61', 'voice:endingSeconds');
    expect(() => f.repository.start({ ...f.request(), voiceChatRef: f.chat() })).toThrow();
  });

  it('fences previous assignments and abandons reservations on durable reopen recovery', () => {
    const f = fixture();
    const a = start(f, true);
    const request = f.request('surface-b');
    const challenge = conflict(f, request);
    f.repository.start({ ...request, takeover: { token: challenge.takeover.token } });
    const reopened = reopen(f);
    reopened.repository.recover();
    expect(reopened.repository.status(a.request.voiceChatRef)?.state).toBe('failed');
    expect(reopened.repository.start(request).kind).toBe('conflict');
    expect(() => reopened.repository.ready(a.authority)).toThrow();
    expect(() => reopened.repository.heartbeat(a.authority)).toThrow();
    const b = start(reopened, true);
    expect(b.status.session.generation).toBeGreaterThan(a.status.session.generation + 1);
    expect(reopened.repository.start(request)).toEqual({ kind: 'conflict', status: b.connected });
    expect(reopened.repository.start(a.request)).toMatchObject({ kind: 'assigned', status: { state: 'failed' } });
  });

  it('requires committed checkpoint, closed history prefix and contiguous event receipts before saved', () => {
    const f = fixture();
    const a = start(f, true);
    const request = f.request('surface-b');
    const challenge = conflict(f, request);
    f.repository.start({ ...request, takeover: { token: challenge.takeover.token } });
    const end = f.repository.snapshot(a.status.session).end!;
    const claim = { endId: end.endId, finalStateRevision: 1, throughHistorySeq: 2, lastEventSeq: 3 };
    expect(f.repository.finish(a.authority, claim)).toEqual({ kind: 'pending' });
    f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 1, 2)').run(a.status.session.sessionId);
    f.database.db
      .prepare('INSERT INTO fixture_history VALUES (?, 1, 0), (?, 2, 1)')
      .run(a.status.session.sessionId, a.status.session.sessionId);
    f.database.db
      .prepare('INSERT INTO fixture_events VALUES (?, 1), (?, 3)')
      .run(a.status.session.sessionId, a.status.session.sessionId);
    expect(f.repository.finish(a.authority, claim)).toEqual({ kind: 'pending' });
    f.database.db
      .prepare('UPDATE fixture_history SET committed = 1 WHERE session_id = ?')
      .run(a.status.session.sessionId);
    expect(f.repository.finish(a.authority, claim)).toEqual({ kind: 'pending' });
    expect(f.repository.finish(a.authority, { ...claim, lastEventSeq: 1 })).toEqual({ kind: 'pending' });
    f.database.db.prepare('INSERT INTO fixture_events VALUES (?, 2)').run(a.status.session.sessionId);
    const finish = f.repository.finish(a.authority, claim);
    expect(finish).toEqual({ endId: end.endId, outcome: 'saved', persistedStateRevision: 1, persistedHistorySeq: 2 });
    expect(f.repository.start(request)).toMatchObject({ kind: 'assigned', status: { state: 'starting' } });
    expect(f.repository.finish(a.authority, claim)).toEqual(finish);
    expect(f.repository.finish(a.authority, { ...claim, lastEventSeq: 4 })).toEqual({ kind: 'idConflict' });
    expect(reopen(f).repository.finish(a.authority, claim)).toEqual(finish);
  });

  it('does not call a checkpoint saved while a later history reservation is unresolved', () => {
    const f = fixture();
    const a = start(f, true);
    f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 1, 0)').run(a.status.session.sessionId);
    f.database.db.prepare('INSERT INTO fixture_history VALUES (?, 1, 0)').run(a.status.session.sessionId);
    const endId = randomUUID();
    f.repository.end(a.status.session, 'surface-a', { endId, reason: 'hangup' });
    expect(
      f.repository.finish(a.authority, { endId, finalStateRevision: 1, throughHistorySeq: 0, lastEventSeq: 0 }),
    ).toEqual({ kind: 'pending' });
  });

  it('reports actual stored positions on timeout and failure, never claimed revisions', () => {
    const f = fixture();
    const a = start(f, true);
    f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 2, 3)').run(a.status.session.sessionId);
    f.database.db.prepare('INSERT INTO fixture_history VALUES (?, 3, 1)').run(a.status.session.sessionId);
    f.repository.fail(a.authority);
    const endId = f.repository.snapshot(a.status.session).end!.endId;
    const claim = { endId, finalStateRevision: 999, throughHistorySeq: 999, lastEventSeq: 999 };
    expect(f.repository.finish(a.authority, claim)).toEqual({ kind: 'pending' });
    f.advance(10_000);
    const result = f.repository.finish(a.authority, claim);
    expect(result).toEqual({ endId, outcome: 'timedOut', persistedStateRevision: 2, persistedHistorySeq: 3 });
    expect(f.repository.finish(a.authority, claim)).toEqual(result);
    expect(f.repository.status(a.request.voiceChatRef)?.state).toBe('failed');
  });

  it('does not acknowledge finish or grant the successor if the durable transaction fails', () => {
    const f = fixture();
    const a = start(f, true);
    const request = f.request('surface-b');
    const challenge = conflict(f, request);
    f.repository.start({ ...request, takeover: { token: challenge.takeover.token } });
    const endId = f.repository.snapshot(a.status.session).end!.endId;
    f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 1, 0)').run(a.status.session.sessionId);
    const claim = { endId, finalStateRevision: 1, throughHistorySeq: 0, lastEventSeq: 0 };
    f.database.db.exec(`CREATE TRIGGER reject_terminal BEFORE UPDATE ON voice_sessions
      WHEN json_extract(NEW.record_json, '$.status.state') IN ('ended', 'failed')
      BEGIN SELECT RAISE(ABORT, 'Injected storage failure'); END`);
    expect(() => f.repository.finish(a.authority, claim)).toThrow('Injected storage failure');
    expect(f.repository.start(request).kind).toBe('reserved');
    expect(f.repository.snapshot(a.status.session).finish).toBeUndefined();
    const reopened = reopen(f);
    expect(reopened.repository.snapshot(a.status.session).finish).toBeUndefined();
    reopened.database.db.exec('DROP TRIGGER reject_terminal');
    expect(reopened.repository.finish(a.authority, claim)).toMatchObject({
      outcome: 'saved',
      persistedStateRevision: 1,
    });
    expect(reopened.repository.start(request).kind).toBe('assigned');
  });

  it('rolls recovery back on a receipt read failure and never invents stored positions', () => {
    const f = fixture();
    const a = start(f, true);
    f.database.db.exec('DROP TABLE fixture_history');
    expect(() => f.repository.recover()).toThrow();
    expect(f.repository.snapshot(a.status.session).finish).toBeUndefined();
    // Startup cannot install admissions until recovery succeeds; restore the real fixture and retry.
    const recovered = reopen(f);
    recovered.repository.recover();
    expect(recovered.repository.snapshot(a.status.session).finish).toMatchObject({
      outcome: 'failed',
      persistedStateRevision: 0,
      persistedHistorySeq: 0,
    });
  });

  it('keeps authenticated host surface and plugin context separate from untrusted payloads', () => {
    const f = fixture();
    const service = new VoiceSessionService(f.repository);
    expect(() => service.start(f.request(), { surfaceId: 'different' })).toThrow(/another surface/);
    const a = start(f, true);
    expect(() =>
      service.end(a.status.session, { endId: randomUUID(), reason: 'hangup' }, { surfaceId: 'different' }),
    ).toThrow();
    expect(() =>
      service.finish(
        { endId: randomUUID(), finalStateRevision: 999, throughHistorySeq: 999, lastEventSeq: 999 },
        { ...a.authority, pluginId: 'different' },
      ),
    ).toThrow();
  });

  it('rejects foreign instance, plugin, fixed identity, surface and stale generation', () => {
    const f = fixture();
    const a = start(f, true);
    expect(() =>
      f.repository.start({ ...f.request(), voiceChatRef: { ...a.request.voiceChatRef, instanceId: randomUUID() } }),
    ).toThrow();
    for (const authority of [
      { ...a.authority, pluginId: 'other' },
      { ...a.authority, fixedConfigHash: 'a'.repeat(64) },
      { ...a.authority, surfaceId: 'other' },
      { ...a.authority, session: { ...a.authority.session, generation: 7 } },
    ])
      expect(() => f.repository.heartbeat(authority)).toThrow();
    f.database.db
      .prepare('UPDATE voice_chats SET fixed_config = ? WHERE id = ?')
      .run('{"changed":true}', a.request.voiceChatRef.voiceChatId);
    expect(() => f.repository.heartbeat(a.authority)).toThrow();
  });

  it('does not wrap an exhausted generation counter or create a partially assigned start', () => {
    const f = fixture();
    f.database.db
      .prepare('INSERT INTO voice_session_owners VALUES (?, ?, NULL)')
      .run(f.request().voiceChatRef.voiceChatId, Number.MAX_SAFE_INTEGER);
    const request = f.request();
    expect(() => f.repository.start(request)).toThrow();
    expect(
      f.database.db.prepare('SELECT 1 FROM voice_session_starts WHERE start_id = ?').get(request.startId),
    ).toBeUndefined();
  });
});

describe('transaction-scoped voice writes', () => {
  it('rejects preflight and other connections and rolls admission/mutation back together', () => {
    const f = fixture();
    const a = start(f, true);
    const authority = finalWrite(a.authority);
    expect(() => f.guard.assertAllowed(f.database.db, authority)).toThrow(/transaction/);
    const second = new DatabaseService({ dataDir: f.dir });
    databases.push(second);
    expect(() => second.db.transaction(() => f.guard.assertAllowed(second.db, authority))()).toThrow(/owning database/);
    expect(() =>
      f.database.db.transaction(() => {
        f.guard.admit(f.database.db, authority);
        f.guard.assertAllowed(f.database.db, authority);
        f.database.db.prepare('INSERT INTO fixture_history VALUES (?, 1, 1)').run(a.status.session.sessionId);
        throw new Error('Mutation failed');
      })(),
    ).toThrow('Mutation failed');
    expect(f.database.db.prepare('SELECT * FROM fixture_history').all()).toEqual([]);
    expect(f.database.db.prepare('SELECT * FROM voice_session_admissions').all()).toEqual([]);
  });

  it('allows only prior-admitted final/checkpoint writes while ending and rejects all old writes at deadline', () => {
    const f = fixture();
    const a = start(f, true);
    const final = finalWrite(a.authority);
    const checkpoint = {
      ...final,
      request: {
        category: 'checkpoint' as const,
        session: a.authority.session,
        pluginId: a.authority.pluginId,
        fixedConfigHash: a.authority.fixedConfigHash,
        writeId: randomUUID(),
      },
    };
    f.database.db.transaction(() => {
      f.guard.admit(f.database.db, final);
      f.guard.admit(f.database.db, checkpoint);
    })();
    f.repository.end(a.status.session, 'surface-a', { endId: randomUUID(), reason: 'hangup' });
    const commitFinal = () =>
      f.database.db.transaction(() => {
        f.guard.assertAllowed(f.database.db, final);
        f.database.db.prepare('INSERT INTO fixture_history VALUES (?, 1, 1)').run(a.status.session.sessionId);
        f.guard.assertAllowed(f.database.db, checkpoint);
        f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 1, 1)').run(a.status.session.sessionId);
      })();
    expect(() => commitFinal()).not.toThrow();
    expect(() => f.database.db.transaction(() => f.guard.admit(f.database.db, final))()).toThrow();
    const rejected: VoiceSessionWriteGuardRequest[] = [
      { ...final.request, utteranceId: randomUUID() },
      { ...checkpoint.request, writeId: randomUUID() },
      { category: 'newInput', session: a.authority.session, surfaceId: 'surface-a' },
      {
        category: 'newWork',
        session: a.authority.session,
        pluginId: a.authority.pluginId,
        fixedConfigHash: a.authority.fixedConfigHash,
      },
      {
        category: 'inputApplied',
        session: a.authority.session,
        pluginId: a.authority.pluginId,
        fixedConfigHash: a.authority.fixedConfigHash,
        inputId: randomUUID(),
      },
    ];
    for (const request of rejected)
      expect(() =>
        f.database.db.transaction(() => f.guard.assertAllowed(f.database.db, { surfaceId: 'surface-a', request }))(),
      ).toThrow();
    f.advance(10_000);
    expect(() => f.database.db.transaction(() => f.guard.assertAllowed(f.database.db, final))()).toThrow(
      /deadlineExpired/,
    );
    f.repository.maintain();
    start(f, true);
    expect(() => f.database.db.transaction(() => f.guard.assertAllowed(f.database.db, checkpoint))()).toThrow(/stale/);
  });

  it('checks identity and liveness inside the transaction even after a successful earlier check', () => {
    const f = fixture();
    const a = start(f, true);
    const final = finalWrite(a.authority);
    f.database.db.transaction(() => f.guard.assertAllowed(f.database.db, final))();
    for (const invalid of [
      { ...final, surfaceId: 'other' },
      { ...final, request: { ...final.request, pluginId: 'other' } },
      { ...final, request: { ...final.request, fixedConfigHash: 'f'.repeat(64) } },
      { ...final, request: { ...final.request, session: { ...a.authority.session, generation: 42 } } },
    ])
      expect(() => f.database.db.transaction(() => f.guard.assertAllowed(f.database.db, invalid))()).toThrow(/stale/);
    f.advance(20_000);
    expect(() => f.database.db.transaction(() => f.guard.assertAllowed(f.database.db, final))()).toThrow(
      /deadlineExpired/,
    );
  });
});

function start(f: ReturnType<typeof fixture>, connected = false) {
  const request = f.request();
  const result = f.repository.start(request);
  if (result.kind !== 'assigned') throw new Error('Expected assignment');
  const authority = f.repository.binding(result.status.session);
  return {
    request,
    status: result.status,
    authority,
    connected: connected ? f.repository.ready(authority) : undefined,
  };
}

function conflict(f: ReturnType<typeof fixture>, request: ReturnType<ReturnType<typeof fixture>['request']>) {
  const result = f.repository.start(request);
  if (result.kind !== 'conflict' || !result.takeover) throw new Error('Expected challenge');
  return { ...result, takeover: result.takeover };
}

function reopen(f: ReturnType<typeof fixture>) {
  f.database.onApplicationShutdown();
  const database = new DatabaseService({ dataDir: f.dir });
  databases.push(database);
  const guard = new VoiceSessionWriteGuard(database, f.clock);
  const receipts = new SqlReceiptFixture(database);
  return { ...f, database, guard, receipts, repository: new VoiceSessionRepository(database, guard, receipts) };
}

function finalWrite(authority: ReturnType<typeof start>['authority']) {
  return {
    surfaceId: authority.surfaceId,
    request: {
      category: 'finalTranscript' as const,
      session: authority.session,
      pluginId: authority.pluginId,
      fixedConfigHash: authority.fixedConfigHash,
      utteranceId: randomUUID(),
    },
  };
}
