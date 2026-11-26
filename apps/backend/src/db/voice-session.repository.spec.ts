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
afterEach(async () => {
  for (const database of databases.splice(0)) await database.onApplicationShutdown();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pk-voice-session-'));
  directories.push(dir);
  let now = 1_000_000;
  const clock = { now: () => now };
  const database = await DatabaseService.create({ dataDir: dir });
  databases.push(database);
  const instanceId = new InstanceRepository(database).instanceId;
  const guard = new VoiceSessionWriteGuard(database, clock);
  const receipts = new SqlReceiptFixture(database);
  await receipts.ready;
  const repository = new VoiceSessionRepository(database, guard, receipts);
  const chat = async () => {
    const voiceChatId = randomUUID();
    await database.db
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
  const voiceChatRef = await chat();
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
  it('rejects gated overlap with an unresolved legacy surface reservation without stranding its assignment', async () => {
    const f = await fixture();
    const outgoing = await start(f);
    const legacy = f.request('surface-s');
    const challenge = await conflict(f, legacy);
    expect((await f.repository.start({ ...legacy, takeover: { token: challenge.takeover.token } })).kind).toBe(
      'reserved',
    );
    f.advance(9000);
    const gated = { ...f.request('surface-s'), voiceChatRef: await f.chat() };
    expect(await f.repository.prepareSurfaceStart(gated)).toEqual({ kind: 'replay', result: { kind: 'pending' } });
    expect(await f.repository.status(gated.voiceChatRef)).toBeUndefined();
    f.advance(1000);
    await f.repository.maintain();
    const assigned = await f.repository.start(legacy);
    expect(assigned).toMatchObject({ kind: 'assigned', status: { state: 'starting' } });
    if (assigned.kind !== 'assigned') throw new Error('Expected the legacy replacement');
    expect(assigned.status.session.generation).toBe(outgoing.authority.session.generation + 1);
    expect(await f.repository.start(legacy)).toEqual(assigned);
  });

  it('holds an assigned surface through durable launch acknowledgement and preserves completed replay', async () => {
    const f = await fixture();
    const request = f.request();
    const prepared = await f.repository.prepareSurfaceStart(request);
    if (prepared.kind !== 'prepared') throw new Error('Expected held admission');
    const other = { ...f.request(), voiceChatRef: await f.chat() };
    expect(await f.repository.start(other)).toEqual({ kind: 'pending' });
    const assigned = await f.repository.releaseSurfaceStart(prepared.admission);
    expect(assigned.kind).toBe('assigned');
    expect(await f.repository.start(other)).toEqual({ kind: 'pending' });
    expect(await f.repository.prepareSurfaceStart(other)).toEqual({ kind: 'replay', result: { kind: 'pending' } });
    expect(await f.repository.start(request)).toEqual(assigned);
    await f.repository.completeSurfaceStart(prepared.admission);
    const row = (await f.database.db
      .prepare('SELECT record_json FROM voice_session_starts WHERE start_id = ?')
      .get(request.startId)) as { record_json: string };
    expect(JSON.parse(row.record_json)).not.toHaveProperty('surfaceAdmission');
    expect((await f.repository.start(other)).kind).toBe('assigned');
    expect(await f.repository.start(request)).toEqual(assigned);
    await expect(async () => await f.repository.completeSurfaceStart(prepared.admission)).rejects.toThrow();
  });

  it('does not acknowledge a gate before assignment', async () => {
    const f = await fixture();
    const prepared = await f.repository.prepareSurfaceStart(f.request());
    if (prepared.kind !== 'prepared') throw new Error('Expected held admission');
    await expect(async () => await f.repository.completeSurfaceStart(prepared.admission)).rejects.toThrow();
    expect(await f.repository.start({ ...f.request(), voiceChatRef: await f.chat() })).toEqual({ kind: 'pending' });
  });

  it.each(['abandon', 'expire', 'recover'] as const)(
    'clears an assigned but unacknowledged gate on %s without reviving it',
    async (action) => {
      const f = await fixture();
      const request = f.request();
      const prepared = await f.repository.prepareSurfaceStart(request);
      if (prepared.kind !== 'prepared') throw new Error('Expected held admission');
      const assigned = await f.repository.releaseSurfaceStart(prepared.admission);
      if (assigned.kind !== 'assigned') throw new Error('Expected assignment');
      if (action === 'abandon') await f.repository.abandonSurfaceStart(prepared.admission);
      else if (action === 'expire') {
        f.advance(5000);
        await f.repository.maintain();
      } else await f.repository.recover();
      const row = (await f.database.db
        .prepare('SELECT record_json FROM voice_session_starts WHERE start_id = ?')
        .get(request.startId)) as { record_json: string };
      expect(JSON.parse(row.record_json).abandoned).toBe(true);
      expect((await f.repository.snapshot(assigned.status.session)).status.state).toBe(
        action === 'recover' ? 'failed' : 'ending',
      );
      const other = { ...f.request(), voiceChatRef: await f.chat() };
      expect((await f.repository.start(other)).kind).toBe('assigned');
      if (action === 'recover')
        await expect(async () => await f.repository.releaseSurfaceStart(prepared.admission)).rejects.toThrow();
      else {
        expect(await f.repository.releaseSurfaceStart(prepared.admission)).toEqual({ kind: 'pending' });
        await f.repository.completeSurfaceStart(prepared.admission);
      }
      expect(await f.repository.start(request)).toMatchObject({
        kind: 'assigned',
        status: { session: assigned.status.session },
      });
    },
  );

  it('keeps the assigned hold and capability when durable launch acknowledgement fails', async () => {
    const f = await fixture();
    const request = f.request();
    const prepared = await f.repository.prepareSurfaceStart(request);
    if (prepared.kind !== 'prepared') throw new Error('Expected held admission');
    const assigned = await f.repository.releaseSurfaceStart(prepared.admission);
    await f.database.db.exec(`CREATE TRIGGER reject_launch_ack BEFORE UPDATE ON voice_session_starts
      WHEN json_extract(OLD.record_json, '$.surfaceAdmission') IS NOT NULL
       AND json_extract(NEW.record_json, '$.surfaceAdmission') IS NULL
      BEGIN SELECT RAISE(ABORT, 'injected launch acknowledgement failure'); END`);
    await expect(async () => await f.repository.completeSurfaceStart(prepared.admission)).rejects.toThrow(
      'injected launch acknowledgement failure',
    );
    expect(await f.repository.start({ ...f.request(), voiceChatRef: await f.chat() })).toEqual({ kind: 'pending' });
    expect(await f.repository.releaseSurfaceStart(prepared.admission)).toEqual(assigned);
    await f.database.db.exec('DROP TRIGGER reject_launch_ack');
    await f.repository.completeSurfaceStart(prepared.admission);
    expect(await f.repository.start(request)).toEqual(assigned);
  });

  it('holds prospective ownership until its exact predecessor ends and rejects copied or foreign admission authority', async () => {
    const f = await fixture();
    const a = await start(f);
    const request = { ...f.request(), voiceChatRef: await f.chat() };
    const prepared = await f.repository.prepareSurfaceStart(request, a.authority);
    if (prepared.kind !== 'prepared') throw new Error('Expected a held admission');
    expect(await f.repository.status(request.voiceChatRef)).toBeUndefined();
    expect(await f.repository.start({ ...request, startId: randomUUID(), surfaceId: 'rival' })).toEqual({
      kind: 'pending',
    });
    expect(await f.repository.start({ ...request, startId: randomUUID(), voiceChatRef: await f.chat() })).toEqual({
      kind: 'pending',
    });
    expect(await f.repository.releaseSurfaceStart(prepared.admission)).toEqual({ kind: 'pending' });
    await expect(async () => await f.repository.releaseSurfaceStart({ ...prepared.admission })).rejects.toThrow();
    const otherRepository = new VoiceSessionRepository(f.database, f.guard, f.receipts);
    await expect(async () => await otherRepository.releaseSurfaceStart(prepared.admission)).rejects.toThrow();
    await f.repository.end(a.authority.session, a.authority.surfaceId, { endId: randomUUID(), reason: 'chatSwitch' });
    f.advance(10_000);
    await f.repository.maintain();
    const result = await f.repository.releaseSurfaceStart(prepared.admission);
    expect(result.kind).toBe('assigned');
    if (result.kind !== 'assigned') throw new Error('Expected assignment after predecessor');
    expect((await f.repository.snapshot(result.status.session)).startDeadline).toBe(f.clock.now() + 20_000);
    await f.repository.completeSurfaceStart(prepared.admission);
    await expect(async () => await f.repository.releaseSurfaceStart(prepared.admission)).rejects.toThrow();
  });

  it('does not assign a gated takeover on outgoing close and abandons it without revival at expiry', async () => {
    const f = await fixture();
    const a = await start(f);
    const request = f.request('surface-b');
    const challenge = await conflict(f, request);
    const prepared = await f.repository.prepareSurfaceStart({
      ...request,
      takeover: { token: challenge.takeover.token },
    });
    if (prepared.kind !== 'prepared') throw new Error('Expected held takeover');
    expect((await f.repository.releaseSurfaceStart(prepared.admission)).kind).toBe('reserved');
    f.advance(10_000);
    await f.repository.maintain();
    expect((await f.repository.status(request.voiceChatRef))?.session).toEqual(a.authority.session);
    expect((await f.repository.status(request.voiceChatRef))?.state).toBe('ended');
    expect(await f.repository.start(request)).toEqual({ kind: 'pending' });
    f.advance(5000);
    expect(await f.repository.releaseSurfaceStart(prepared.admission)).toEqual({ kind: 'pending' });
    await f.repository.abandonSurfaceStart(prepared.admission);
    await f.repository.abandonSurfaceStart(prepared.admission);
    expect((await f.repository.snapshot(a.authority.session)).replacementStartId).toBeUndefined();
    expect(await f.repository.start(request)).toEqual({ kind: 'pending' });
    const replacement = await f.repository.start({ ...request, startId: randomUUID() });
    expect(replacement.kind).toBe('assigned');
    expect(await f.repository.releaseSurfaceStart(prepared.admission)).toEqual({ kind: 'pending' });
  });

  it('abandons held starts before restart recovery while retaining legacy journal replay semantics', async () => {
    const f = await fixture();
    const legacyRequest = f.request();
    const legacy = await f.repository.start(legacyRequest);
    if (legacy.kind !== 'assigned') throw new Error('Expected legacy assignment');
    const heldRequest = { ...f.request(), voiceChatRef: await f.chat() };
    const held = await f.repository.prepareSurfaceStart(heldRequest, await f.repository.binding(legacy.status.session));
    if (held.kind !== 'prepared') throw new Error('Expected held start');
    const restored = new VoiceSessionRepository(f.database, f.guard, f.receipts);
    await restored.recover();
    expect(await restored.status(heldRequest.voiceChatRef)).toBeUndefined();
    expect(await restored.start(heldRequest)).toEqual({ kind: 'pending' });
    expect(await restored.start(legacyRequest)).toMatchObject({ kind: 'assigned', status: { state: 'failed' } });
    await expect(async () => await restored.releaseSurfaceStart(held.admission)).rejects.toThrow();
    expect((await restored.start({ ...heldRequest, startId: randomUUID() })).kind).toBe('assigned');
  });

  it('serializes starts and confirmations and gives the reserved successor a fresh starting window', async () => {
    const f = await fixture();
    const requests = [f.request(), f.request('surface-b')];
    const [first, second] = await Promise.all(requests.map(async (request) => await f.repository.start(request)));
    expect(first.kind).toBe('assigned');
    expect(second.kind).toBe('conflict');
    if (first.kind !== 'assigned' || second.kind !== 'conflict' || !second.takeover)
      throw new Error('Expected conflict');
    const otherRequest = f.request('surface-c');
    const other = await f.repository.start(otherRequest);
    if (other.kind !== 'conflict' || !other.takeover) throw new Error('Expected another challenge');
    const [reserved, loser] = await Promise.all(
      [
        { ...requests[1], takeover: { token: second.takeover.token } },
        { ...otherRequest, takeover: { token: other.takeover.token } },
      ].map(async (request) => await f.repository.start(request)),
    );
    expect(reserved.kind).toBe('reserved');
    expect((await f.repository.status(first.status.session.voiceChatRef))?.state).toBe('ending');
    expect(loser.kind).toBe('conflict');
    f.advance(10_000);
    await f.repository.maintain();
    const replay = await f.repository.start(requests[1]);
    expect(replay.kind).toBe('assigned');
    if (replay.kind !== 'assigned') throw new Error('Expected successor');
    expect(replay.status.session.generation).toBe(first.status.session.generation + 1);
    f.advance(19_999);
    await f.repository.maintain();
    expect((await f.repository.status(requests[1].voiceChatRef))?.state).toBe('starting');
  });

  it('keeps heartbeat revisions stable but invalidates a challenge after a real status change', async () => {
    const f = await fixture();
    const a = await start(f);
    const request = f.request('surface-b');
    const challenge = await conflict(f, request);
    await f.repository.ready(a.authority);
    const current = await f.repository.status(request.voiceChatRef);
    expect(await f.repository.start({ ...request, takeover: { token: challenge.takeover.token } })).toEqual({
      kind: 'conflict',
      status: current,
    });
    const fresh = await conflict(f, request);
    f.advance(5_000);
    expect(await f.repository.heartbeat(a.authority)).toEqual(current);
    expect((await f.repository.start({ ...request, takeover: { token: fresh.takeover.token } })).kind).toBe('reserved');
  });

  it('expires challenges at 30 seconds and binds them to chat, surface, start and generation', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const request = f.request('surface-b');
    const challenge = await conflict(f, request);
    for (const modified of [
      { ...request, startId: randomUUID() },
      { ...request, surfaceId: 'other' },
    ]) {
      expect((await f.repository.start({ ...modified, takeover: { token: challenge.takeover.token } })).kind).toBe(
        'conflict',
      );
    }
    for (let i = 0; i < 3; i++) {
      f.advance(10_000);
      await f.repository.heartbeat(a.authority);
    }
    expect(await f.repository.start({ ...request, takeover: { token: challenge.takeover.token } })).toEqual({
      kind: 'conflict',
      status: a.connected,
    });
    expect(await f.repository.status(request.voiceChatRef)).toEqual(a.connected);
  });

  it('replays assigned and reserved start IDs durably despite changed defaults, rejecting changed identity', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const request = f.request('surface-b');
    const challenge = await conflict(f, request);
    const reserved = await f.repository.start({ ...request, takeover: { token: challenge.takeover.token } });
    await f.database.db
      .prepare('INSERT INTO settings VALUES (?, ?)')
      .run('voice-plugin-policy:test-plugin', '{"inactivitySeconds":300,"countdownSeconds":40}');
    await f.database.db
      .prepare('UPDATE voice_chats SET mutable_config = ?, config_revision = 1 WHERE id = ?')
      .run('{"voice":"new"}', request.voiceChatRef.voiceChatId);
    expect(await f.repository.start(request)).toEqual(reserved);
    expect(await f.repository.start({ ...request, surfaceId: 'changed' })).toEqual({ kind: 'idConflict' });
    expect(await f.repository.start({ ...request, voiceChatRef: await f.chat() })).toEqual({ kind: 'idConflict' });
    const reopened = await reopen(f);
    expect(await reopened.repository.start(request)).toEqual(reserved);
    reopened.advance(10_000);
    await reopened.repository.maintain();
    const replay = await reopened.repository.start(request);
    if (replay.kind !== 'assigned') throw new Error('Expected assigned replay');
    expect((await reopened.repository.snapshot(replay.status.session)).policy.inactivitySeconds).toBe(120);
    expect((await reopened.repository.snapshot(replay.status.session)).config.configRevision).toBe(0);
    expect((await reopened.repository.start(a.request)).kind).toBe('assigned');
    expect((await reopened.repository.snapshot(a.status.session)).status.state).toBe('ended');
  });

  it('does not bind a conflicted start ID and keeps separate chats independent across connections', async () => {
    const f = await fixture();
    await start(f, true);
    const request = f.request('surface-b');
    await conflict(f, request);
    expect(
      await f.database.db.prepare('SELECT 1 FROM voice_session_starts WHERE start_id = ?').get(request.startId),
    ).toBeUndefined();
    const other = { ...request, voiceChatRef: await f.chat() };
    expect((await f.repository.start(other)).kind).toBe('assigned');
    const secondDatabase = await DatabaseService.create({ dataDir: f.dir });
    databases.push(secondDatabase);
    const second = new VoiceSessionRepository(
      secondDatabase,
      new VoiceSessionWriteGuard(secondDatabase, f.clock),
      new SqlReceiptFixture(secondDatabase),
    );
    const results = await Promise.all(
      [f.repository, second].map(async (repository) => await repository.start(f.request('surface-c'))),
    );
    expect(results.map((result) => result.kind)).toEqual(['conflict', 'conflict']);
  });

  it('serializes two database connections competing for an empty chat and the same takeover', async () => {
    const f = await fixture();
    const secondDatabase = await DatabaseService.create({ dataDir: f.dir });
    databases.push(secondDatabase);
    const second = new VoiceSessionRepository(
      secondDatabase,
      new VoiceSessionWriteGuard(secondDatabase, f.clock),
      new SqlReceiptFixture(secondDatabase),
    );
    const requests = [f.request(), f.request('surface-b')];
    const results = await Promise.all(
      [f.repository, second].map(async (repository, index) => await repository.start(requests[index])),
    );
    expect(results.map((result) => result.kind)).toEqual(['assigned', 'conflict']);
    const first = results[0];
    const otherRequest = f.request('surface-c');
    const b = await conflict(f, requests[1]);
    const c = await conflict(f, otherRequest);
    const confirmations = await Promise.all([
      Promise.resolve().then(async () => await second.start({ ...requests[1], takeover: { token: b.takeover.token } })),
      Promise.resolve().then(
        async () => await f.repository.start({ ...otherRequest, takeover: { token: c.takeover.token } }),
      ),
    ]);
    expect(confirmations.map((result) => result.kind).sort()).toEqual(['conflict', 'reserved']);
    f.advance(10_000);
    await second.maintain();
    const winner = await f.repository.start(requests[1]);
    if (first.kind !== 'assigned' || winner.kind !== 'assigned') throw new Error('Expected assignments');
    expect(winner.status.session.generation).toBe(first.status.session.generation + 1);
    expect(await second.start({ ...otherRequest, takeover: { token: c.takeover.token } })).toEqual({
      kind: 'conflict',
      status: winner.status,
    });
  });

  it('fixes the ending deadline and replays end after replacement without touching the new owner', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const end = { endId: randomUUID(), reason: 'hangup' as const };
    const first = await f.repository.end(a.status.session, 'surface-a', end);
    f.advance(9_999);
    expect(await f.repository.end(a.status.session, 'surface-a', end)).toEqual(first);
    expect(await f.repository.end(a.status.session, 'surface-a', { ...end, reason: 'chatSwitch' })).toEqual({
      kind: 'idConflict',
    });
    expect(await f.repository.end(a.status.session, 'surface-a', { ...end, endId: randomUUID() })).toEqual({
      kind: 'idConflict',
    });
    f.advance(1);
    await f.repository.maintain();
    const terminal = await f.repository.end(a.status.session, 'surface-a', end);
    expect('status' in terminal && terminal.status.state).toBe('ended');
    const b = await start(f);
    expect(await f.repository.end(a.status.session, 'surface-a', end)).toEqual(terminal);
    expect(await f.repository.status(b.request.voiceChatRef)).toEqual(b.status);
  });

  it('reserves one successor during normal ending without replacing its end identity or deadline', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const end = { endId: randomUUID(), reason: 'hangup' as const };
    await f.repository.end(a.status.session, 'surface-a', end);
    const original = await f.repository.snapshot(a.status.session);
    const bRequest = f.request('surface-b');
    const cRequest = f.request('surface-c');
    const b = await conflict(f, bRequest);
    const c = await conflict(f, cRequest);
    f.advance(5_000);
    const reserved = await f.repository.start({ ...bRequest, takeover: { token: b.takeover.token } });
    expect(reserved.kind).toBe('reserved');
    expect((await f.repository.snapshot(a.status.session)).end).toEqual(original.end);
    expect((await f.repository.snapshot(a.status.session)).status.statusRevision).toBe(
      original.status.statusRevision + 1,
    );
    expect((await f.repository.start({ ...cRequest, takeover: { token: c.takeover.token } })).kind).toBe('conflict');
    expect(await f.repository.start(bRequest)).toEqual(reserved);
    f.advance(5_000);
    await f.repository.maintain();
    const assigned = await f.repository.start(bRequest);
    expect(assigned.kind).toBe('assigned');
    expect(await f.repository.start({ ...cRequest, takeover: { token: c.takeover.token } })).toMatchObject({
      kind: 'conflict',
      status: { state: 'starting' },
    });
  });

  it('bounds startup and heartbeat loss, and late events cannot revive ownership', async () => {
    const f = await fixture();
    const a = await start(f);
    f.advance(20_000);
    await f.repository.maintain();
    expect((await f.repository.status(a.request.voiceChatRef))?.state).toBe('ending');
    await expect(async () => await f.repository.ready(a.authority)).rejects.toThrow();
    expect((await f.repository.heartbeat(a.authority)).state).toBe('ending');
    f.advance(10_000);
    await f.repository.maintain();
    expect((await f.repository.status(a.request.voiceChatRef))?.state).toBe('failed');
    const b = await start(f, true);
    f.advance(19_999);
    await f.repository.maintain();
    expect((await f.repository.status(b.request.voiceChatRef))?.state).toBe('connected');
    f.advance(1);
    expect((await f.repository.heartbeat(b.authority)).state).toBe('ending');
    f.advance(10_000);
    await f.repository.maintain();
    expect((await f.repository.snapshot(b.status.session)).finish?.outcome).toBe('timedOut');
    const c = await start(f);
    await expect(async () => await f.repository.heartbeat(b.authority)).rejects.toThrow();
    await expect(async () => await f.repository.ready(a.authority)).rejects.toThrow();
    expect(await f.repository.status(c.request.voiceChatRef)).toEqual(c.status);
  });

  it('commits startup expiry before rejecting late readiness and never extends a lost lease through failure', async () => {
    const f = await fixture();
    const a = await start(f);
    f.advance(20_000);
    await expect(async () => await f.repository.ready(a.authority)).rejects.toThrow();
    expect((await f.repository.status(a.request.voiceChatRef))?.state).toBe('ending');
    f.advance(10_000);
    await f.repository.maintain();
    const b = await start(f, true);
    f.advance(25_000);
    expect((await f.repository.fail(b.authority)).state).toBe('ending');
    expect((await f.repository.snapshot(b.status.session)).end!.deadline - f.clock.now()).toBe(5_000);
    f.advance(5_000);
    await f.repository.maintain();
    expect((await f.repository.status(b.request.voiceChatRef))?.state).toBe('failed');
  });

  it('pins bounded flush and conversation policy at assignment and keeps control clocks separate', async () => {
    const f = await fixture();
    await f.database.db.prepare('INSERT INTO settings VALUES (?, ?)').run('voice:endingSeconds', '1');
    const a = await start(f, true);
    await f.database.db.prepare('UPDATE settings SET value_json = ? WHERE key = ?').run('60', 'voice:endingSeconds');
    f.advance(5_000);
    await f.repository.heartbeat(a.authority);
    expect((await f.repository.snapshot(a.status.session)).lastHeartbeatAt).toBe(f.clock.now());
    const end = await f.repository.end(a.status.session, 'surface-a', { endId: randomUUID(), reason: 'hangup' });
    expect('endingDeadline' in end && Date.parse(end.endingDeadline) - f.clock.now()).toBe(1_000);
    f.advance(1_000);
    await f.repository.maintain();
    const b = await start(f);
    expect((await f.repository.snapshot(b.status.session)).policy.endingSeconds).toBe(60);
    await f.database.db.prepare('UPDATE settings SET value_json = ? WHERE key = ?').run('61', 'voice:endingSeconds');
    await expect(
      async () => await f.repository.start({ ...f.request(), voiceChatRef: await f.chat() }),
    ).rejects.toThrow();
  });

  it('fences previous assignments and abandons reservations on durable reopen recovery', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const request = f.request('surface-b');
    const challenge = await conflict(f, request);
    await f.repository.start({ ...request, takeover: { token: challenge.takeover.token } });
    const reopened = await reopen(f);
    await reopened.repository.recover();
    expect((await reopened.repository.status(a.request.voiceChatRef))?.state).toBe('failed');
    expect((await reopened.repository.start(request)).kind).toBe('conflict');
    await expect(async () => await reopened.repository.ready(a.authority)).rejects.toThrow();
    await expect(async () => await reopened.repository.heartbeat(a.authority)).rejects.toThrow();
    const b = await start(reopened, true);
    expect(b.status.session.generation).toBeGreaterThan(a.status.session.generation + 1);
    expect(await reopened.repository.start(request)).toEqual({ kind: 'conflict', status: b.connected });
    expect(await reopened.repository.start(a.request)).toMatchObject({ kind: 'assigned', status: { state: 'failed' } });
  });

  it('requires committed checkpoint, closed history prefix and contiguous event receipts before saved', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const request = f.request('surface-b');
    const challenge = await conflict(f, request);
    await f.repository.start({ ...request, takeover: { token: challenge.takeover.token } });
    const end = (await f.repository.snapshot(a.status.session)).end!;
    const claim = { endId: end.endId, finalStateRevision: 1, throughHistorySeq: 2, lastEventSeq: 3 };
    expect(await f.repository.finish(a.authority, claim)).toEqual({ kind: 'pending' });
    await f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 1, 2)').run(a.status.session.sessionId);
    await f.database.db
      .prepare('INSERT INTO fixture_history VALUES (?, 1, 0), (?, 2, 1)')
      .run(a.status.session.sessionId, a.status.session.sessionId);
    await f.database.db
      .prepare('INSERT INTO fixture_events VALUES (?, 1), (?, 3)')
      .run(a.status.session.sessionId, a.status.session.sessionId);
    expect(await f.repository.finish(a.authority, claim)).toEqual({ kind: 'pending' });
    await f.database.db
      .prepare('UPDATE fixture_history SET committed = 1 WHERE session_id = ?')
      .run(a.status.session.sessionId);
    expect(await f.repository.finish(a.authority, claim)).toEqual({ kind: 'pending' });
    expect(await f.repository.finish(a.authority, { ...claim, lastEventSeq: 1 })).toEqual({ kind: 'pending' });
    await f.database.db.prepare('INSERT INTO fixture_events VALUES (?, 2)').run(a.status.session.sessionId);
    const finish = await f.repository.finish(a.authority, claim);
    expect(finish).toEqual({ endId: end.endId, outcome: 'saved', persistedStateRevision: 1, persistedHistorySeq: 2 });
    expect(await f.repository.start(request)).toMatchObject({ kind: 'assigned', status: { state: 'starting' } });
    expect(await f.repository.finish(a.authority, claim)).toEqual(finish);
    expect(await f.repository.finish(a.authority, { ...claim, lastEventSeq: 4 })).toEqual({ kind: 'idConflict' });
    expect(await (await reopen(f)).repository.finish(a.authority, claim)).toEqual(finish);
  });

  it('does not call a checkpoint saved while a later history reservation is unresolved', async () => {
    const f = await fixture();
    const a = await start(f, true);
    await f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 1, 0)').run(a.status.session.sessionId);
    await f.database.db.prepare('INSERT INTO fixture_history VALUES (?, 1, 0)').run(a.status.session.sessionId);
    const endId = randomUUID();
    await f.repository.end(a.status.session, 'surface-a', { endId, reason: 'hangup' });
    expect(
      await f.repository.finish(a.authority, { endId, finalStateRevision: 1, throughHistorySeq: 0, lastEventSeq: 0 }),
    ).toEqual({ kind: 'pending' });
  });

  it('reports actual stored positions on timeout and failure, never claimed revisions', async () => {
    const f = await fixture();
    const a = await start(f, true);
    await f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 2, 3)').run(a.status.session.sessionId);
    await f.database.db.prepare('INSERT INTO fixture_history VALUES (?, 3, 1)').run(a.status.session.sessionId);
    await f.repository.fail(a.authority);
    const endId = (await f.repository.snapshot(a.status.session)).end!.endId;
    const claim = { endId, finalStateRevision: 999, throughHistorySeq: 999, lastEventSeq: 999 };
    expect(await f.repository.finish(a.authority, claim)).toEqual({ kind: 'pending' });
    f.advance(10_000);
    const result = await f.repository.finish(a.authority, claim);
    expect(result).toEqual({ endId, outcome: 'timedOut', persistedStateRevision: 2, persistedHistorySeq: 3 });
    expect(await f.repository.finish(a.authority, claim)).toEqual(result);
    expect((await f.repository.status(a.request.voiceChatRef))?.state).toBe('failed');
  });

  it('does not acknowledge finish or grant the successor if the durable transaction fails', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const request = f.request('surface-b');
    const challenge = await conflict(f, request);
    await f.repository.start({ ...request, takeover: { token: challenge.takeover.token } });
    const endId = (await f.repository.snapshot(a.status.session)).end!.endId;
    await f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 1, 0)').run(a.status.session.sessionId);
    const claim = { endId, finalStateRevision: 1, throughHistorySeq: 0, lastEventSeq: 0 };
    await f.database.db.exec(`CREATE TRIGGER reject_terminal BEFORE UPDATE ON voice_sessions
      WHEN json_extract(NEW.record_json, '$.status.state') IN ('ended', 'failed')
      BEGIN SELECT RAISE(ABORT, 'Injected storage failure'); END`);
    await expect(async () => await f.repository.finish(a.authority, claim)).rejects.toThrow('Injected storage failure');
    expect((await f.repository.start(request)).kind).toBe('reserved');
    expect((await f.repository.snapshot(a.status.session)).finish).toBeUndefined();
    const reopened = await reopen(f);
    expect((await reopened.repository.snapshot(a.status.session)).finish).toBeUndefined();
    await reopened.database.db.exec('DROP TRIGGER reject_terminal');
    expect(await reopened.repository.finish(a.authority, claim)).toMatchObject({
      outcome: 'saved',
      persistedStateRevision: 1,
    });
    expect((await reopened.repository.start(request)).kind).toBe('assigned');
  });

  it('rolls recovery back on a receipt read failure and never invents stored positions', async () => {
    const f = await fixture();
    const a = await start(f, true);
    await f.database.db.exec('DROP TABLE fixture_history');
    await expect(async () => await f.repository.recover()).rejects.toThrow();
    expect((await f.repository.snapshot(a.status.session)).finish).toBeUndefined();
    // Startup cannot install admissions until recovery succeeds; restore the real fixture and retry.
    const recovered = await reopen(f);
    await recovered.repository.recover();
    expect((await recovered.repository.snapshot(a.status.session)).finish).toMatchObject({
      outcome: 'failed',
      persistedStateRevision: 0,
      persistedHistorySeq: 0,
    });
  });

  it('keeps authenticated host surface and plugin context separate from untrusted payloads', async () => {
    const f = await fixture();
    const service = new VoiceSessionService(f.repository);
    await expect(async () => await service.start(f.request(), { surfaceId: 'different' })).rejects.toThrow(
      /another surface/,
    );
    const a = await start(f, true);
    await expect(
      async () =>
        await service.end(a.status.session, { endId: randomUUID(), reason: 'hangup' }, { surfaceId: 'different' }),
    ).rejects.toThrow();
    await expect(
      async () =>
        await service.finish(
          { endId: randomUUID(), finalStateRevision: 999, throughHistorySeq: 999, lastEventSeq: 999 },
          { ...a.authority, pluginId: 'different' },
        ),
    ).rejects.toThrow();
  });

  it('rejects foreign instance, plugin, fixed identity, surface and stale generation', async () => {
    const f = await fixture();
    const a = await start(f, true);
    await expect(
      async () =>
        await f.repository.start({
          ...f.request(),
          voiceChatRef: { ...a.request.voiceChatRef, instanceId: randomUUID() },
        }),
    ).rejects.toThrow();
    for (const authority of [
      { ...a.authority, pluginId: 'other' },
      { ...a.authority, fixedConfigHash: 'a'.repeat(64) },
      { ...a.authority, surfaceId: 'other' },
      { ...a.authority, session: { ...a.authority.session, generation: 7 } },
    ])
      await expect(async () => await f.repository.heartbeat(authority)).rejects.toThrow();
    await f.database.db
      .prepare('UPDATE voice_chats SET fixed_config = ? WHERE id = ?')
      .run('{"changed":true}', a.request.voiceChatRef.voiceChatId);
    await expect(async () => await f.repository.heartbeat(a.authority)).rejects.toThrow();
  });

  it('does not wrap an exhausted generation counter or create a partially assigned start', async () => {
    const f = await fixture();
    await f.database.db
      .prepare('INSERT INTO voice_session_owners VALUES (?, ?, NULL)')
      .run(f.request().voiceChatRef.voiceChatId, Number.MAX_SAFE_INTEGER);
    const request = f.request();
    await expect(async () => await f.repository.start(request)).rejects.toThrow();
    expect(
      await f.database.db.prepare('SELECT 1 FROM voice_session_starts WHERE start_id = ?').get(request.startId),
    ).toBeUndefined();
  });
});

describe('transaction-scoped voice writes', () => {
  it('rejects other connections and rolls admission/mutation back together', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const authority = finalWrite(a.authority);
    const second = await DatabaseService.create({ dataDir: f.dir });
    databases.push(second);
    await expect(
      async () => await second.db.transaction(async () => await f.guard.assertAllowed(second.db, authority))(),
    ).rejects.toThrow(/owning database/);
    await expect(
      async () =>
        await f.database.db.transaction(async () => {
          await f.guard.admit(f.database.db, authority);
          await f.guard.assertAllowed(f.database.db, authority);
          await f.database.db.prepare('INSERT INTO fixture_history VALUES (?, 1, 1)').run(a.status.session.sessionId);
          throw new Error('Mutation failed');
        })(),
    ).rejects.toThrow('Mutation failed');
    expect(await f.database.db.prepare('SELECT * FROM fixture_history').all()).toEqual([]);
    expect(await f.database.db.prepare('SELECT * FROM voice_session_admissions').all()).toEqual([]);
  });

  it('allows only prior-admitted final/checkpoint writes while ending and rejects all old writes at deadline', async () => {
    const f = await fixture();
    const a = await start(f, true);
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
    await f.database.db.transaction(async () => {
      await f.guard.admit(f.database.db, final);
      await f.guard.admit(f.database.db, checkpoint);
    })();
    await f.repository.end(a.status.session, 'surface-a', { endId: randomUUID(), reason: 'hangup' });
    const commitFinal = async () =>
      await f.database.db.transaction(async () => {
        await f.guard.assertAllowed(f.database.db, final);
        await f.database.db.prepare('INSERT INTO fixture_history VALUES (?, 1, 1)').run(a.status.session.sessionId);
        await f.guard.assertAllowed(f.database.db, checkpoint);
        await f.database.db.prepare('INSERT INTO fixture_checkpoints VALUES (?, 1, 1)').run(a.status.session.sessionId);
      })();
    await commitFinal();
    await expect(
      async () => await f.database.db.transaction(async () => await f.guard.admit(f.database.db, final))(),
    ).rejects.toThrow();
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
      await expect(
        async () =>
          await f.database.db.transaction(
            async () => await f.guard.assertAllowed(f.database.db, { surfaceId: 'surface-a', request }),
          )(),
      ).rejects.toThrow();
    f.advance(10_000);
    await expect(
      async () => await f.database.db.transaction(async () => await f.guard.assertAllowed(f.database.db, final))(),
    ).rejects.toThrow(/deadlineExpired/);
    await f.repository.maintain();
    await start(f, true);
    await expect(
      async () => await f.database.db.transaction(async () => await f.guard.assertAllowed(f.database.db, checkpoint))(),
    ).rejects.toThrow(/stale/);
  });

  it('checks identity and liveness inside the transaction even after a successful earlier check', async () => {
    const f = await fixture();
    const a = await start(f, true);
    const final = finalWrite(a.authority);
    await f.database.db.transaction(async () => await f.guard.assertAllowed(f.database.db, final))();
    for (const invalid of [
      { ...final, surfaceId: 'other' },
      { ...final, request: { ...final.request, pluginId: 'other' } },
      { ...final, request: { ...final.request, fixedConfigHash: 'f'.repeat(64) } },
      { ...final, request: { ...final.request, session: { ...a.authority.session, generation: 42 } } },
    ])
      await expect(
        async () => await f.database.db.transaction(async () => await f.guard.assertAllowed(f.database.db, invalid))(),
      ).rejects.toThrow(/stale/);
    f.advance(20_000);
    await expect(
      async () => await f.database.db.transaction(async () => await f.guard.assertAllowed(f.database.db, final))(),
    ).rejects.toThrow(/deadlineExpired/);
  });
});

async function start(f: Awaited<ReturnType<typeof fixture>>, connected = false) {
  const request = f.request();
  const result = await f.repository.start(request);
  if (result.kind !== 'assigned') throw new Error('Expected assignment');
  const authority = await f.repository.binding(result.status.session);
  return {
    request,
    status: result.status,
    authority,
    connected: connected ? await f.repository.ready(authority) : undefined,
  };
}

async function conflict(
  f: Awaited<ReturnType<typeof fixture>>,
  request: ReturnType<Awaited<ReturnType<typeof fixture>>['request']>,
) {
  const result = await f.repository.start(request);
  if (result.kind !== 'conflict' || !result.takeover) throw new Error('Expected challenge');
  return { ...result, takeover: result.takeover };
}

async function reopen(f: Awaited<ReturnType<typeof fixture>>) {
  await f.database.onApplicationShutdown();
  const database = await DatabaseService.create({ dataDir: f.dir });
  databases.push(database);
  const guard = new VoiceSessionWriteGuard(database, f.clock);
  const receipts = new SqlReceiptFixture(database);
  await receipts.ready;
  return { ...f, database, guard, receipts, repository: new VoiceSessionRepository(database, guard, receipts) };
}

function finalWrite(authority: Awaited<ReturnType<typeof start>>['authority']) {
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
