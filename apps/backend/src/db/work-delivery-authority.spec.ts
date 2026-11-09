import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DatabaseVersionError } from './database.service';
import { workDeliveryFixture as fixture } from './work-deliveries.fixture';
import { workHash, workJson, type ReceiverScope, type RetryScope, type WorkGuard } from './work-deliveries.schema';

const { migrations } = vi.hoisted(() => ({ migrations: { oldBuild: false } }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readdirSync: (dir: string) => {
      const names = fs.readdirSync(dir);
      return migrations.oldBuild && /[\\/]migrations$/.test(dir)
        ? names.filter((name) => name !== '0013_work_delivery_authority.sql')
        : names;
    },
  };
});

const allow = (): true => true;

describe('caller-bound work delivery admission', () => {
  it('commits receiver, ordered outbox and one Voice handoff, then observes without mutation', () => {
    const f = fixture();
    const voice = f.voice();
    const { requestId, threadRef } = f.envelope;
    const actor = voice.sender.original.callerId;
    const assertAccess = (scope: unknown): true => {
      expect(scope).toEqual({ requestId, threadRef, actor });
      expect(f.database.db.inTransaction).toBe(true);
      return true;
    };
    const authority = { actor, sender: voice.sender, assertAccess };
    expect(f.repository.receiveAndQueue(f.envelope, authority)).toMatchObject({
      kind: 'accepted',
      delivery: { deliveryRevision: 1, status: 'queued' },
    });
    const before = f.registerSnapshot();
    f.reopen();
    expect(f.repository.receiveAndQueue(f.envelope, authority)).toMatchObject({ kind: 'observed' });
    expect(f.database.db.prepare('SELECT actor, outbox_order, delivery_revision FROM work_deliveries').all()).toEqual([
      { actor, outbox_order: 1, delivery_revision: 1 },
    ]);
    expect(f.database.db.prepare('SELECT request_id, observation_json FROM work_sender_intents').all()).toEqual([
      { request_id: requestId, observation_json: null },
    ]);
    expect(f.history.read(voice.ref).entries).toMatchObject([
      { item: { handoff: { requestId, threadRef, status: 'queued' } } },
    ]);
    const occupied = { requestId, threadRef, actor: 'different-actor' };
    expect(() => f.repository.statusForCaller(occupied, allow)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.statusForCaller({ ...occupied, requestId: randomUUID() }, allow)).toThrow(
      'REGISTER_UNAVAILABLE',
    );
    expect(f.registerSnapshot()).toEqual(before);
  });

  it('rolls back every admission row if the final guard returns an asynchronous denial', async () => {
    const f = fixture();
    const voice = f.voice();
    const before = f.registerSnapshot();
    let checks = 0;
    const assertAccess = (): true => {
      if (++checks === 1) return true;
      return Promise.reject(new Error('revoked')) as unknown as true;
    };
    expect(() =>
      f.repository.receiveAndQueue(f.envelope, {
        actor: voice.sender.original.callerId,
        sender: voice.sender,
        assertAccess,
      }),
    ).toThrow('REGISTER_UNAVAILABLE');
    expect(checks).toBe(2);
    await Promise.resolve();
    for (const table of ['work_deliveries', 'work_sender_intents', 'voice_handoff_history', 'voice_history']) {
      expect(f.database.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
    }
    expect(f.registerSnapshot()).toEqual(before);
  });

  it.each([
    false,
    undefined,
    1,
    { then: (_: unknown, reject: (reason: Error) => void) => reject(new Error('denied')) },
  ])('rejects non-true access or retirement guards without changing the register (%s)', async (value) => {
    const f = fixture();
    const guard = (() => value) as unknown as WorkGuard<ReceiverScope>;
    const scope = { actor: 'owner', requestId: f.envelope.requestId, threadRef: f.envelope.threadRef };
    const before = f.registerSnapshot();
    expect(() => f.repository.receiveAndQueue(f.envelope, { actor: scope.actor, assertAccess: guard })).toThrow(
      'REGISTER_UNAVAILABLE',
    );
    expect(() => f.repository.statusForCaller(scope, guard)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.retireTarget(scope.threadRef, (() => value) as unknown as () => true)).toThrow(
      'REGISTER_UNAVAILABLE',
    );
    await Promise.resolve();
    expect(f.registerSnapshot()).toEqual(before);
  });

  it('uses the same transaction for T12 source checks and rejects an expired source at the final cut', () => {
    const f = fixture();
    const voice = f.voice();
    const before = f.registerSnapshot();
    const clock = vi.spyOn(Date, 'now');
    let access = 0;
    try {
      expect(() =>
        f.repository.receiveAndQueue(f.envelope, {
          actor: voice.sender.original.callerId,
          sender: voice.sender,
          assertAccess: () => {
            if (++access === 2) clock.mockReturnValue(Number.MAX_SAFE_INTEGER);
            return true;
          },
        }),
      ).toThrow('deadlineExpired');
      expect(access).toBe(2);
      expect(f.registerSnapshot()).toEqual(before);
    } finally {
      clock.mockRestore();
    }
  });

  it('separates a proven clean miss, a guessed ID and sender-only reservation', () => {
    const f = fixture();
    const voice = f.voice();
    const { requestId, threadRef } = f.envelope;
    const actor = voice.sender.original.callerId;
    const scope = { requestId, threadRef, actor };
    const absence = { intake: f.envelope, assertOriginal: allow };
    expect(() => f.repository.statusForCaller(scope, allow)).toThrow('REGISTER_UNAVAILABLE');
    expect(f.repository.statusForCaller(scope, allow, absence)).toEqual({ found: false, requestId, threadRef });
    expect(f.repository.readRetryCandidate(scope, 0, allow, absence)).toEqual({ kind: 'absent' });
    const remote = { ...f.envelope, threadRef: { ...threadRef, instanceId: randomUUID() } };
    expect(f.repository.prepareSenderOnce(remote, voice.sender, allow)).toMatchObject({ kind: 'accepted' });
    const after = f.registerSnapshot();
    expect(f.repository.prepareSenderOnce(remote, voice.sender, allow)).toMatchObject({ kind: 'observed' });
    expect(
      f.repository.readOriginalSender(requestId, actor, (resolved) => {
        expect(resolved.threadRef).toEqual(remote.threadRef);
        return true;
      }),
    ).toEqual({ ...voice.sender, intake: remote });
    expect(() => f.repository.readOriginalSender(requestId, 'wrong-actor', allow)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.statusForCaller(scope, allow, absence)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.readRetryCandidate(scope, 0, allow, absence)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.receiveAndQueue(f.envelope, { actor, assertAccess: allow })).toThrow(
      'REGISTER_UNAVAILABLE',
    );
    expect(f.history.read(voice.ref).entries).toHaveLength(1);
    expect(f.registerSnapshot()).toEqual(after);
  });

  it('retires an empty target and refuses reuse even after reopen, without another witness advance', () => {
    const f = fixture();
    const { requestId, threadRef } = f.envelope;
    const scope = { actor: 'owner', requestId, threadRef };
    const before = f.registerSnapshot();
    let checks = 0;
    expect(() =>
      f.repository.retireTarget(threadRef, () => {
        if (++checks === 2) throw new Error('execution is active');
        return true;
      }),
    ).toThrow('REGISTER_UNAVAILABLE');
    expect(f.registerSnapshot()).toEqual(before);
    f.repository.retireTarget(threadRef, allow);
    const after = f.registerSnapshot();
    f.reopen();
    expect(f.database.db.prepare('SELECT * FROM work_delivery_retired_targets').all()).toEqual([
      { owner_instance_id: threadRef.instanceId, thread_id: threadRef.threadId },
    ]);
    const absence = { intake: f.envelope, assertOriginal: allow };
    expect(() => f.repository.statusForCaller(scope, allow, absence)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.receiveAndQueue(f.envelope, { actor: scope.actor, assertAccess: allow })).toThrow(
      'REGISTER_UNAVAILABLE',
    );
    f.repository.retireTarget(threadRef, allow);
    expect(f.registerSnapshot()).toEqual(after);
  });

  it('migrates a real older register and refuses reopening it with the older migration set', () => {
    migrations.oldBuild = true;
    try {
      const f = fixture();
      const voice = f.voice();
      const intake = f.envelope;
      const { requestId, threadRef } = intake;
      const original = workJson(intake);
      const record = workJson({
        requestId,
        threadRef,
        state: 'received',
        receiptAt: new Date().toISOString(),
        deliveryRevision: 0,
      });
      f.database.db
        .transaction(() => {
          f.database.db
            .prepare(
              `INSERT INTO work_deliveries
          (request_id, owner_instance_id, thread_id, intake_json, intake_hash, record_json, delivery_revision)
          VALUES (?, ?, ?, ?, ?, ?, 0)`,
            )
            .run(requestId, threadRef.instanceId, threadRef.threadId, original, workHash(original), record);
          f.database.db
            .prepare('INSERT INTO work_sender_intents VALUES (?, ?, ?, NULL, ?, 0)')
            .run(requestId, workJson(voice.sender), original, workJson(voice.ref));
          f.history.appendHandoff(f.database.db, voice.sender.authority, {
            text: intake.text,
            handoff: { requestId, threadRef, status: 'unknown' },
          });
        })
        .immediate();
      expect(
        f.database.db.prepare("SELECT name FROM pragma_table_info('work_deliveries') WHERE name = 'actor'").get(),
      ).toBeUndefined();
      migrations.oldBuild = false;
      f.reopen();
      const actor = voice.sender.original.callerId;
      const scope = { actor, requestId, threadRef };
      const before = f.registerSnapshot();
      expect(f.repository.readOriginalSender(requestId, actor, allow)).toEqual({ ...voice.sender, intake });
      expect(f.repository.receive(intake)).toMatchObject({ deliveryRevision: 0 });
      expect(() => f.repository.prepareSenderOnce(intake, voice.sender, allow)).toThrow('REGISTER_UNAVAILABLE');
      expect(() => f.repository.receiveAndQueue(intake, { actor, assertAccess: allow })).toThrow(
        'REGISTER_UNAVAILABLE',
      );
      expect(() => f.repository.readRetryCandidate(scope, 0, allow)).toThrow('REGISTER_UNAVAILABLE');
      expect(() => f.database.db.prepare('UPDATE work_deliveries SET actor = ?').run(actor)).toThrow('immutable');
      expect(f.registerSnapshot()).toEqual(before);
      f.repository.retireTarget(threadRef, allow);
      expect(
        f.database.db
          .prepare('SELECT actor, intake_hash, intake_json, prepared_json, tombstone FROM work_deliveries')
          .get(),
      ).toEqual({ actor: null, intake_hash: workHash(original), intake_json: '{}', prepared_json: null, tombstone: 1 });
      expect(f.database.db.prepare('SELECT intake_json FROM work_sender_intents').get()).toEqual({ intake_json: '{}' });
      expect(() => f.repository.readOriginalSender(requestId, actor, allow)).toThrow('REGISTER_UNAVAILABLE');
      migrations.oldBuild = true;
      expect(() => f.reopen()).toThrow(DatabaseVersionError);
    } finally {
      migrations.oldBuild = false;
    }
  });

  it.each(['access', 'proof', 'deadline'] as const)('rolls back a new claim at the final %s cut', (denial) => {
    const f = fixture();
    const { requestId, threadRef, text, images, options } = f.envelope;
    const actor = 'owner';
    const scope: RetryScope = {
      actor,
      requestId,
      threadRef,
      binding: {
        requestId,
        threadRef,
        callerId: actor,
        expectedDeliveryRevision: 0,
        previousAttemptId: null,
        confirmationId: randomUUID(),
      },
    };
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const before = f.registerSnapshot();
    let access = 0;
    let proof = 0;
    try {
      expect(() =>
        f.repository.commitConfirmedRetry({
          scope,
          assertAccess: () => {
            if (++access === 2 && denial === 'access') throw new Error('revoked');
            return true;
          },
          assertPendingProof: (checked) => {
            expect(checked.originalIntake).toEqual(f.envelope);
            if (++proof === 2 && denial === 'proof')
              return Promise.reject(new Error('revoked grant')) as unknown as true;
            if (proof === 2 && denial === 'deadline') clock.mockReturnValue(now + 1);
            return true;
          },
          deadline: now + 1,
          mode: { kind: 'absent', original: { intake: f.envelope, assertOriginal: allow } },
          stagedArtifact: { text, images, options },
        }),
      ).toThrow(denial === 'deadline' ? 'UNCONFIRMED_RETRY' : 'REGISTER_UNAVAILABLE');
      expect(access).toBe(2);
      expect(proof).toBe(denial === 'access' ? 1 : 2);
      expect(f.registerSnapshot()).toEqual(before);
    } finally {
      clock.mockRestore();
    }
  });

  it('checks the exact closed predecessor and bound artifact, and observes consumption racing a read', () => {
    const f = fixture();
    const intake = f.envelope;
    const { requestId, threadRef, images, options } = intake;
    const actor = 'original-actor';
    f.repository.receiveAndQueue(intake, { actor, assertAccess: allow });
    const artifact = { text: 'exact bound artifact', images, options };
    f.repository.bindPrepared(requestId, artifact);
    const predecessor = f.repository.claim(requestId, 1);
    const failure = f.repository.closeBeforeSdk(predecessor);
    const binding = {
      requestId,
      threadRef,
      callerId: actor,
      expectedDeliveryRevision: failure.deliveryRevision,
      previousAttemptId: predecessor.attemptId,
      confirmationId: randomUUID(),
    };
    const scope = { actor, requestId, threadRef, binding };
    const pending = {
      scope,
      assertAccess: allow,
      assertPendingProof: allow,
      deadline: Date.now() + 60_000,
      mode: { kind: 'received' as const },
      stagedArtifact: artifact,
    };
    expect(f.repository.readConsumedRetry(scope, allow)).toBeUndefined();
    expect(f.repository.readRetryCandidate(scope, failure.deliveryRevision, allow)).toEqual({
      kind: 'received',
      previousAttemptId: predecessor.attemptId,
      intake,
    });
    const before = f.registerSnapshot();
    expect(() =>
      f.repository.commitConfirmedRetry({
        ...pending,
        scope: {
          ...scope,
          binding: { ...binding, previousAttemptId: randomUUID() },
        },
      }),
    ).toThrow('UNCONFIRMED_RETRY');
    expect(() =>
      f.repository.commitConfirmedRetry({ ...pending, stagedArtifact: { ...artifact, text: 'changed' } }),
    ).toThrow('ID_CONFLICT');
    expect(f.registerSnapshot()).toEqual(before);
    const accepted = f.repository.commitConfirmedRetry(pending);
    expect(accepted).toMatchObject({
      kind: 'claimed',
      claim: { queueEntryId: predecessor.queueEntryId, prepared: { artifact } },
    });
    const committed = f.registerSnapshot();
    const assertPendingProof = vi.fn((): true => {
      throw new Error('expired consent');
    });
    expect(f.repository.commitConfirmedRetry({ ...pending, assertPendingProof, deadline: 0 })).toMatchObject({
      kind: 'consumed',
    });
    expect(() =>
      f.repository.commitConfirmedRetry({
        ...pending,
        assertPendingProof,
        deadline: 0,
        assertAccess: () => {
          throw new Error('revoked access');
        },
      }),
    ).toThrow('REGISTER_UNAVAILABLE');
    expect(assertPendingProof).not.toHaveBeenCalled();
    expect(f.registerSnapshot()).toEqual(committed);
  });
});
