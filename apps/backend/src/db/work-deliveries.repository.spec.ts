import { describe, expect, it } from 'vitest';
import { workDeliveryFixture as fixture } from './work-deliveries.fixture';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { VoiceHistorySource } from '../voice/voice-history-source.service';
import { HistorySnapshots } from '../threads/history-snapshots';
import { HistoryCursorStore } from '../threads/history-cursors';

describe('durable work register', () => {
  it.each(['senderFirst', 'receiverFirst'] as const)(
    'rejects a cross-role request ID collision with its original target (%s)',
    (order) => {
      const f = fixture();
      const voice = f.voice();
      const remote = { ...f.envelope, threadRef: { ...f.envelope.threadRef, instanceId: randomUUID() } };
      if (order === 'senderFirst') {
        f.repository.prepareSender(remote, voice.sender);
        expect(() => f.repository.receive(f.envelope)).toThrow('ID_CONFLICT');
        expect(f.repository.senderStatus(remote.requestId, remote.threadRef)).toMatchObject({
          receipt: 'notConfirmed',
          threadRef: remote.threadRef,
        });
      } else {
        f.repository.receive(f.envelope);
        expect(() => f.repository.prepareSender(remote, voice.sender)).toThrow('ID_CONFLICT');
        expect(f.history.read(voice.ref).entries).toEqual([]);
      }
    },
  );

  it('blocks intake and authoritative absence when there is no independently enrolled witness', () => {
    const f = fixture(false);
    expect(() => f.repository.receive(f.envelope)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
  });

  it('durably acknowledges receiver revision zero, and same-ID repeats are status only', () => {
    const f = fixture();
    const received = f.repository.receive(f.envelope);
    expect(received).toMatchObject({
      receipt: 'confirmed',
      deliveryRevision: 0,
      status: 'unknown',
      reason: 'AWAITING_DISPATCH',
    });
    f.reopen();
    expect(f.repository.receive(f.envelope)).toEqual(received);
    expect(f.database.db.prepare('SELECT COUNT(*) AS count FROM work_deliveries').get()).toEqual({ count: 1 });
    expect(f.database.db.prepare('SELECT COUNT(*) AS count FROM work_delivery_attempts').get()).toEqual({ count: 0 });
  });

  it.each(['text', 'images', 'fileRefs', 'chips', 'options', 'threadRef'] as const)(
    'compares the full original %s, not only text or a caller hash',
    (field) => {
      const f = fixture();
      f.repository.receive(f.envelope);
      const changed = {
        ...f.envelope,
        [field]: {
          text: 'different',
          images: [{ data: 'changed', mimeType: 'image/png' }],
          fileRefs: ['other.txt'],
          chips: [{ kind: 'skill', name: 'other', pinned: true }],
          options: { delivery: 'followUp' },
          threadRef: { ...f.envelope.threadRef, threadId: 'other' },
        }[field],
      };
      expect(() => f.repository.receive(changed)).toThrow('ID_CONFLICT');
    },
  );

  it('binds the final artifact once, then claims at most one SDK attempt', () => {
    const f = fixture();
    f.repository.receive(f.envelope);
    f.repository.queue(f.envelope.requestId, 0);
    const artifact = { text: 'expanded original file', images: f.envelope.images, options: f.envelope.options };
    const prepared = f.repository.bindPrepared(f.envelope.requestId, artifact);
    expect(f.repository.bindPrepared(f.envelope.requestId, artifact)).toEqual(prepared);
    expect(() => f.repository.bindPrepared(f.envelope.requestId, { ...artifact, text: 'file changed' })).toThrow(
      'ID_CONFLICT',
    );
    const claim = f.repository.claim(f.envelope.requestId, 1);
    expect(claim.prepared).toEqual(prepared);
    expect(() => f.repository.claim(f.envelope.requestId, 1)).toThrow();
    f.reopen();
    f.repository.recover();
    expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toMatchObject({
      found: true,
      delivery: { status: 'unknown', retry: 'blockedUnknown', queueAcceptedAt: expect.any(String) },
    });
    expect(f.repository.queued()).toEqual([]);
  });

  it('checks the exact bound owner and current state without updating either register table', () => {
    const f = fixture();
    const { requestId, threadRef, images, options } = f.envelope;
    f.repository.receive(f.envelope);
    f.repository.queue(requestId, 0);
    f.repository.bindPrepared(requestId, { text: 'prepared', images, options });
    const claim = f.repository.claim(requestId, 1);
    expect(() => f.repository.assertBoundAttempt(claim, false)).toThrow('UNSAFE_ATTEMPT');
    f.repository.enterSdk(claim);
    f.repository.sdkAccepted(claim);
    const continuity = () => f.database.db.prepare('SELECT * FROM work_delivery_continuity').get();
    const before = continuity();
    const accepted = f.repository.status(requestId, threadRef);
    expect(() => f.repository.assertBoundAttempt(claim, false)).not.toThrow();
    expect(() => f.repository.assertBoundAttempt({ ...claim, claimId: randomUUID() }, false)).toThrow('UNSAFE_ATTEMPT');
    expect(() => f.repository.assertBoundAttempt({ ...claim, queueEntryId: randomUUID() }, true)).toThrow(
      'UNSAFE_ATTEMPT',
    );
    expect(continuity()).toEqual(before);
    expect(f.repository.status(requestId, threadRef)).toEqual(accepted);
  });

  it('retains normal rich images beyond plugin text limits and compares complete review data', () => {
    const f = fixture();
    const input = {
      ...f.envelope,
      images: [{ data: 'i'.repeat(200_000), mimeType: 'image/png' }],
      review: {
        comments: [{ id: 'review', file: 'file.ts', side: 'new', line: 2, snippet: 'line', text: 'original review' }],
      },
    };
    f.repository.receive(input);
    expect(() =>
      f.repository.receive({ ...input, review: { comments: [{ ...input.review.comments[0], text: 'changed' }] } }),
    ).toThrow('ID_CONFLICT');
    expect(f.repository.intake(input.requestId).images[0].data).toHaveLength(200_000);
    let accessed = false;
    const accessor = { ...f.envelope, requestId: randomUUID() };
    Object.defineProperty(accessor, 'text', {
      enumerable: true,
      get: () => {
        accessed = true;
        return 'unsafe';
      },
    });
    expect(() => f.repository.receive(accessor)).toThrow();
    expect(accessed).toBe(false);
  });

  it.each(['beforeIntake', 'queued'] as const)(
    'blocks replay after restoring a %s backup behind a later SDK claim',
    (boundary) => {
      const f = fixture();
      let backup = boundary === 'beforeIntake' ? f.backup() : '';
      f.repository.receive(f.envelope);
      f.repository.queue(f.envelope.requestId, 0);
      if (boundary === 'queued') backup = f.backup();
      f.repository.bindPrepared(f.envelope.requestId, {
        text: 'prepared',
        images: f.envelope.images,
        options: f.envelope.options,
      });
      const claim = f.repository.claim(f.envelope.requestId, 1);
      f.repository.enterSdk(claim);
      let sdkCalls = 1;
      f.restore(backup);
      expect(() => f.repository.queued().forEach(() => sdkCalls++)).toThrow('REGISTER_UNAVAILABLE');
      expect(() => f.repository.receive(f.envelope)).toThrow('REGISTER_UNAVAILABLE');
      expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
      expect(sdkCalls).toBe(1);
    },
  );

  it('rolls back sender, receiver and the handoff together when presentation insertion fails', () => {
    const f = fixture();
    const voice = f.voice();
    f.database.db.exec(
      "CREATE TRIGGER refuse_handoff BEFORE INSERT ON voice_history BEGIN SELECT RAISE(ABORT, 'handoff fault'); END",
    );
    expect(() => f.repository.receive(f.envelope, voice.sender)).toThrow('handoff fault');
    for (const table of ['work_deliveries', 'work_sender_intents', 'voice_handoff_history', 'voice_history'])
      expect(f.database.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    f.database.db.exec('DROP TRIGGER refuse_handoff');
    f.repository.receive(f.envelope, voice.sender);
    f.repository.receive(f.envelope, voice.sender);
    expect(f.history.read(voice.ref).entries).toHaveLength(1);
    expect(f.database.db.prepare('SELECT observation_json FROM work_sender_intents').get()).toEqual({
      observation_json: null,
    });
    expect(() => f.repository.observeSender({ ...f.repository.receive(f.envelope), deliveryRevision: 1 })).toThrow(
      'ID_CONFLICT',
    );
    expect(() =>
      f.repository.receive(f.envelope, {
        ...voice.sender,
        original: { ...voice.sender.original, selectedTarget: f.envelope.threadRef },
      }),
    ).toThrow('ID_CONFLICT');
  });

  it('reads a retained sender only through its saved chat and original target after ending the voice session', () => {
    const f = fixture();
    const voice = f.voice();
    const other = f.voice();
    const { requestId, threadRef } = f.envelope;
    const { authority, original } = voice.sender;
    f.repository.receive(f.envelope, voice.sender);
    const endId = randomUUID();
    voice.sessions.end(authority.session, authority.surfaceId, { endId, reason: 'hangup' });
    voice.sessions.recover();
    expect(voice.sessions.status(voice.ref)).toMatchObject({ state: 'failed' });
    expect(f.repository.readVoiceSender(other.ref, requestId, () => true)).toBeUndefined();
    expect(f.repository.readVoiceSender(voice.ref, requestId, () => true, authority.session)).toBe(original.callerId);
    expect(
      f.repository.readVoiceSender(voice.ref, requestId, () => true, {
        ...authority.session,
        generation: authority.session.generation + 1,
      }),
    ).toBeUndefined();
    expect(
      f.repository.readVoiceSender(voice.ref, requestId, ({ threadRef: exact }) => {
        expect(exact).toEqual(threadRef);
        return true;
      }),
    ).toBe(original.callerId);
    expect(() =>
      f.repository.readVoiceSender(voice.ref, requestId, () => {
        throw new Error('Fixture denied receipt access.');
      }),
    ).toThrow('REGISTER_UNAVAILABLE');
    expect(f.history.handoffs(voice.ref)).toMatchObject([{ handoff: { requestId, threadRef } }]);
  });

  it('stores a remote sender observation separately from receiver intake and accepts authoritative revision zero once', () => {
    const f = fixture();
    const voice = f.voice();
    const intake = { ...f.envelope, threadRef: { ...f.envelope.threadRef, instanceId: randomUUID() } };
    const prepared = f.repository.prepareSender(intake, voice.sender);
    expect(prepared).toMatchObject({ receipt: 'notConfirmed', deliveryRevision: 0 });
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_deliveries').get()).toEqual({ n: 0 });
    const received = {
      requestId: intake.requestId,
      threadRef: intake.threadRef,
      deliveryRevision: 0,
      receipt: 'confirmed' as const,
      receiptAt: new Date().toISOString(),
      status: 'unknown' as const,
      reason: 'AWAITING_DISPATCH' as const,
      retry: 'notNeeded' as const,
    };
    expect(f.repository.observeSender(received)).toEqual(received);
    const queued = {
      requestId: intake.requestId,
      threadRef: intake.threadRef,
      deliveryRevision: 1,
      receipt: 'confirmed' as const,
      receiptAt: received.receiptAt,
      status: 'queued' as const,
      queueAcceptedAt: received.receiptAt,
      retry: 'notNeeded' as const,
    };
    f.repository.observeSender(queued);
    expect(() => f.repository.observeSender(received)).toThrow();
    expect(() => f.repository.observeSender({ ...received, deliveryRevision: 1 })).toThrow();
    expect(f.repository.prepareSender(intake, voice.sender)).toEqual(queued);
    expect(f.history.read(voice.ref).entries).toMatchObject([{ revision: 1, item: { handoff: { status: 'queued' } } }]);
  });

  it('revises exactly the handoff row and invalidates its frozen prefix while later appends remain stable', async () => {
    const f = fixture();
    const voice = f.voice();
    f.repository.receive(f.envelope, voice.sender);
    const source = new VoiceHistorySource(f.history);
    const snapshots = new HistorySnapshots(new HistoryCursorStore(Buffer.alloc(32, 7)), () => ({
      patterns: [],
      identity: 'policy-1',
    }));
    const access = {
      authorize: () => ({
        principalId: 'principal',
        connectionId: 'connection',
        ownerInstanceId: voice.ref.instanceId,
      }),
    };
    const read = (cursor?: string) =>
      snapshots.open(access, source, { type: 'voice', ...voice.ref }, 'getChatHistory', { kind: 'all' }, cursor);
    const first = await read();
    const cursor = await snapshots.finish(first, { offset: 0 });
    f.repository.receive({ ...f.envelope, requestId: randomUUID(), text: 'later' }, voice.sender);
    expect((await read(cursor)).snapshotId).toBe(first.snapshotId);
    f.repository.queue(f.envelope.requestId, 0);
    await expect(read(cursor)).rejects.toMatchObject({ code: 'HISTORY_CHANGED' });
    expect(f.history.read(voice.ref).entries).toMatchObject([
      { revision: 1, item: { handoff: { status: 'queued' } } },
      { revision: 0 },
    ]);
    const prepared = f.repository.bindPrepared(f.envelope.requestId, {
      text: 'prepared',
      images: f.envelope.images,
      options: f.envelope.options,
    });
    const claim = f.repository.claim(f.envelope.requestId, 1);
    expect(claim.prepared).toEqual(prepared);
    f.repository.enterSdk(claim);
    voice.sessions.recover();
    f.database.db.exec(
      "CREATE TRIGGER reject_status BEFORE UPDATE ON voice_history BEGIN SELECT RAISE(ABORT, 'status fault'); END",
    );
    expect(() =>
      f.repository.visible(claim, {
        proofId: 'host-owned-proof',
        messageId: 'actual-entry',
        visibleAt: new Date().toISOString(),
      }),
    ).toThrow('status fault');
    expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toMatchObject({
      found: true,
      delivery: { status: 'unknown' },
    });
    expect(
      f.database.db.prepare('SELECT proof_json FROM work_delivery_attempts WHERE attempt_id = ?').get(claim.attemptId),
    ).toEqual({ proof_json: null });
    f.database.db.exec('DROP TRIGGER reject_status');
    f.repository.visible(claim, {
      proofId: 'host-owned-proof',
      messageId: 'actual-entry',
      visibleAt: new Date().toISOString(),
    });
    expect(f.history.read(voice.ref).entries).toHaveLength(2);
    expect(f.history.read(voice.ref).entries[0].item?.handoff?.status).toBe('visible');
  });

  it.each(['tokenWrite', 'commit'] as const)(
    'quarantines after durable witness advance and a failed main %s',
    (boundary) => {
      const f = fixture();
      if (boundary === 'tokenWrite')
        f.database.db.exec(
          "CREATE TRIGGER fail_token BEFORE UPDATE ON work_delivery_continuity BEGIN SELECT RAISE(ABORT, 'token fault'); END",
        );
      else {
        f.database.db.pragma('foreign_keys = ON');
        f.database.db.exec(
          'CREATE TABLE fault_parent (id INTEGER PRIMARY KEY); CREATE TABLE fault_child (parent INTEGER REFERENCES fault_parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER fail_commit AFTER UPDATE ON work_delivery_continuity BEGIN INSERT INTO fault_child VALUES (1); END',
        );
      }
      expect(() => f.repository.receive(f.envelope)).toThrow();
      expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_deliveries').get()).toEqual({ n: 0 });
      f.reopen();
      expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
      expect(() => f.repository.receive(f.envelope)).toThrow('REGISTER_UNAVAILABLE');
    },
  );

  it('rolls back the main mutation and latches unavailability when the witness commit fails', () => {
    const f = fixture();
    f.repository.receive(f.envelope);
    f.close();
    const external = new Database(f.continuity.path, { fileMustExist: true });
    try {
      external.exec(
        "CREATE TRIGGER reject_witness BEFORE UPDATE ON continuity BEGIN SELECT RAISE(ABORT, 'witness fault'); END",
      );
    } finally {
      external.close();
    }
    f.open();
    expect(() => f.repository.queue(f.envelope.requestId, 0)).toThrow('REGISTER_UNAVAILABLE');
    expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('REGISTER_UNAVAILABLE');
    expect(f.database.db.prepare('SELECT delivery_revision FROM work_deliveries').get()).toEqual({
      delivery_revision: 0,
    });
    f.close();
    const repairFixture = new Database(f.continuity.path, { fileMustExist: true });
    repairFixture.exec('DROP TRIGGER reject_witness');
    repairFixture.close();
    f.open();
    expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toMatchObject({
      found: true,
      delivery: { deliveryRevision: 0, reason: 'AWAITING_DISPATCH' },
    });
  });

  it('does not lose historical queue acceptance or reissue after persisted SDK acceptance and restart', () => {
    const f = fixture();
    f.repository.receive(f.envelope);
    const queued = f.repository.queue(f.envelope.requestId, 0);
    f.repository.bindPrepared(f.envelope.requestId, {
      text: 'prepared',
      images: f.envelope.images,
      options: f.envelope.options,
    });
    const claim = f.repository.claim(f.envelope.requestId, 1);
    f.repository.enterSdk(claim);
    expect(f.repository.sdkAccepted(claim)).toMatchObject({
      status: 'queued',
      queueAcceptedAt: 'queueAcceptedAt' in queued ? queued.queueAcceptedAt : undefined,
    });
    f.reopen();
    f.repository.recover();
    expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toMatchObject({
      found: true,
      delivery: {
        status: 'unknown',
        retry: 'blockedUnknown',
        queueAcceptedAt: 'queueAcceptedAt' in queued ? queued.queueAcceptedAt : undefined,
      },
    });
    expect(() => f.repository.enterSdk(claim)).toThrow('UNSAFE_ATTEMPT');
    expect(f.repository.queued()).toEqual([]);
  });

  it.each(['missing', 'malformed', 'wrongOwner', 'wrongRegister'] as const)(
    'blocks an existing database when the external witness is %s',
    (fault) => {
      const f = fixture();
      f.repository.receive(f.envelope);
      f.close();
      if (fault === 'missing') rmSync(f.continuity.path);
      else if (fault === 'malformed') writeFileSync(f.continuity.path, 'unreadable storage');
      else {
        const external = new Database(f.continuity.path, { fileMustExist: true });
        const raw = external.prepare('SELECT record_json FROM continuity').get() as { record_json: string };
        const record = JSON.parse(raw.record_json);
        record[fault === 'wrongOwner' ? 'ownerInstanceId' : 'registerId'] = randomUUID();
        external.prepare('UPDATE continuity SET record_json = ?').run(JSON.stringify(record));
        external.close();
      }
      f.open();
      expect(() => f.repository.receive(f.envelope)).toThrow('REGISTER_UNAVAILABLE');
      expect(() => f.repository.queued()).toThrow('REGISTER_UNAVAILABLE');
    },
  );

  it('keeps permanent tombstones after deleting operational payloads', () => {
    const f = fixture();
    f.repository.receive(f.envelope);
    f.repository.tombstone(f.envelope.requestId);
    f.reopen();
    expect(() => f.repository.receive(f.envelope)).toThrow('TOMBSTONED');
    expect(() => f.repository.receive({ ...f.envelope, text: 'changed replay' })).toThrow('TOMBSTONED');
    expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('TOMBSTONED');
    expect(
      f.database.db.prepare('SELECT intake_json, prepared_json, intake_hash FROM work_deliveries').get(),
    ).toMatchObject({ intake_json: '{}', prepared_json: null, intake_hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it('requires stored trusted consent and a closed predecessor, and consumes once across replay', () => {
    const f = fixture();
    f.repository.receive(f.envelope);
    f.repository.queue(f.envelope.requestId, 0);
    f.repository.bindPrepared(f.envelope.requestId, {
      text: 'prepared',
      images: f.envelope.images,
      options: f.envelope.options,
    });
    const predecessor = f.repository.claim(f.envelope.requestId, 1);
    const failed = f.repository.closeBeforeSdk(predecessor);
    const binding = {
      requestId: f.envelope.requestId,
      threadRef: f.envelope.threadRef,
      callerId: 'authenticated-caller',
      confirmationId: randomUUID(),
      expectedDeliveryRevision: failed.deliveryRevision,
      previousAttemptId: predecessor.attemptId,
    };
    expect(() => f.repository.retry(binding)).toThrow('UNCONFIRMED_RETRY');
    f.repository.storeConfirmation(binding);
    const next = f.repository.retry(binding);
    expect(next.attemptId).not.toBe(predecessor.attemptId);
    expect(next.prepared).toEqual(predecessor.prepared);
    expect(() => f.repository.enterSdk(predecessor)).toThrow('UNSAFE_ATTEMPT');
    expect(f.repository.retry(binding)).toEqual({ ...next, consumption: 'replay' });
    f.repository.enterSdk(next);
    expect(() => f.repository.closeBeforeSdk(next)).toThrow('UNSAFE_ATTEMPT');
    f.reopen();
    expect(f.repository.retry(binding)).toEqual({ ...next, consumption: 'replay' });
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 2 });
  });

  it('reserves a proved absent confirmed retry without making it eligible for ordinary outbox drain', () => {
    const f = fixture();
    const binding = {
      requestId: f.envelope.requestId,
      threadRef: f.envelope.threadRef,
      callerId: 'authenticated-caller',
      confirmationId: randomUUID(),
      expectedDeliveryRevision: 0,
      previousAttemptId: null,
    };
    expect(f.repository.status(binding.requestId, binding.threadRef).found).toBe(false);
    f.repository.reserveAbsentRetry(f.envelope, { mode: 'absent', binding, originalIntake: f.envelope });
    expect(f.repository.queued()).toEqual([]);
    expect(() => f.repository.queue(binding.requestId, 0)).toThrow('UNSAFE_ATTEMPT');
    const prepared = f.repository.bindPrepared(binding.requestId, {
      text: 'once prepared',
      images: f.envelope.images,
      options: f.envelope.options,
    });
    const claim = f.repository.retry(binding);
    expect(claim.prepared).toEqual(prepared);
    f.reopen();
    f.repository.reserveAbsentRetry(f.envelope, { mode: 'absent', binding, originalIntake: f.envelope });
    expect(f.repository.retry(binding)).toEqual({ ...claim, consumption: 'replay' });
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 1 });
    expect(() =>
      f.repository.reserveAbsentRetry(
        { ...f.envelope, text: 'changed' },
        { mode: 'absent', binding, originalIntake: f.envelope },
      ),
    ).toThrow('ID_CONFLICT');
  });
});
