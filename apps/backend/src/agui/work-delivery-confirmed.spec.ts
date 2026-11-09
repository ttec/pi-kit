import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { WorkIntakeEnvelope } from '@pi-kit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import { workDeliveryFixture } from '../db/work-deliveries.fixture';
import type { WorkPendingRetryAuthority } from '../db/work-deliveries.repository';
import { workJson, type RetryScope } from '../db/work-deliveries.schema';
import { latch, workRuntimeFixture } from './work-delivery-runtime.fixture';
import { unavailableWorkRetryIssuer, unavailableWorkRuntime, WorkDeliveryService } from './work-delivery.service';

const allow = (): true => true;
const actor = 'original-actor';
const scopeFor = ({ requestId, threadRef }: WorkIntakeEnvelope): RetryScope => ({
  actor,
  requestId,
  threadRef,
  binding: {
    callerId: actor,
    requestId,
    threadRef,
    confirmationId: randomUUID(),
    expectedDeliveryRevision: 0,
    previousAttemptId: null,
  },
});
const artifactFor = ({ text, images, options }: WorkIntakeEnvelope) => ({ text, images, options });
const absenceFor = (intake: WorkIntakeEnvelope): WorkPendingRetryAuthority => ({
  deadline: Date.now() + 60_000,
  mode: { kind: 'absent', original: { intake, assertOriginal: allow } },
  assertPendingProof: allow,
});

describe('confirmed work retry', () => {
  it.each(['clean miss', 'another actor', 'sender reservation', 'retired target'] as const)(
    'returns the same unavailable result for unproven retry against %s',
    async (boundary) => {
      const f = workDeliveryFixture();
      const intake = f.envelope;
      const scope = scopeFor(intake);
      if (boundary === 'another actor') {
        f.repository.receiveAndQueue(intake, { actor: 'different-actor', assertAccess: allow });
      } else if (boundary === 'sender reservation') {
        const remote = { ...intake, threadRef: { ...intake.threadRef, instanceId: randomUUID() } };
        f.repository.prepareSenderOnce(remote, f.voice().sender, allow);
      } else if (boundary === 'retired target') {
        f.repository.retireTarget(intake.threadRef, allow);
      }
      const assertAvailable = vi.fn();
      const run = vi.fn(async () => undefined);
      const notify = vi.fn();
      const service = new WorkDeliveryService(f.repository, { assertAvailable, run }, unavailableWorkRetryIssuer);
      const authority = {
        mode: { kind: 'received' as const },
        assertPendingProof: vi.fn(allow),
        deadline: Date.now() + 60_000,
      };
      const before = f.registerSnapshot();
      if (boundary === 'clean miss') expect(f.repository.readConsumedRetry(scope, allow)).toBeUndefined();
      await expect
        .soft(service.retryConfirmed(scope, allow, async () => undefined, notify))
        .rejects.toThrow('REGISTER_UNAVAILABLE');
      await expect
        .soft(service.retryConfirmed(scope, allow, async () => authority, notify))
        .rejects.toThrow('REGISTER_UNAVAILABLE');
      expect.soft(() => f.repository.readPendingRetry(scope, allow, authority)).toThrow('REGISTER_UNAVAILABLE');
      expect
        .soft(() =>
          f.repository.commitConfirmedRetry({
            scope,
            assertAccess: allow,
            stagedArtifact: artifactFor(intake),
            ...authority,
          }),
        )
        .toThrow('REGISTER_UNAVAILABLE');
      expect(authority.assertPendingProof).not.toHaveBeenCalled();
      expect(assertAvailable).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(f.registerSnapshot()).toEqual(before);
    },
  );

  it.each([false, true])(
    'loses staged absence to first admission with ordinary/recovered drain (%s)',
    async (recovered) => {
      const f = workDeliveryFixture();
      const intake = f.envelope;
      const scope = scopeFor(intake);
      const staged = latch();
      const release = latch();
      let preparations = 0;
      const invoke = vi.fn(async () => ({ kind: 'handled' as const }));
      const runtime = workRuntimeFixture({
        async prepare(original) {
          if (++preparations !== 1) return artifactFor(original);
          staged.resolve();
          await release.promise;
          return { ...artifactFor(original), text: 'losing in-memory stage' };
        },
        ready: async () => undefined,
        invoke,
      });
      const service = new WorkDeliveryService(f.repository, runtime, unavailableWorkRetryIssuer);
      if (recovered) service.recover();
      const before = f.registerSnapshot();
      const accepted = vi.fn();
      const retry = service.retryConfirmed(scope, allow, async () => absenceFor(intake), accepted);
      const refused = expect(retry).rejects.toThrow('UNCONFIRMED_RETRY');
      await staged.promise;
      try {
        expect(f.registerSnapshot()).toEqual(before);
        expect(service.receiveAndQueue(intake, { actor, assertAccess: allow })).toMatchObject({ kind: 'accepted' });
        const queued = service.drain();
        await Promise.resolve();
        expect(preparations).toBe(1);
        expect(f.database.db.prepare('SELECT actor, outbox_order, prepared_json FROM work_deliveries').get()).toEqual({
          actor,
          outbox_order: 1,
          prepared_json: null,
        });
        release.resolve();
        await refused;
        expect(accepted).not.toHaveBeenCalled();
        await queued;
        expect(preparations).toBe(2);
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(f.repository.prepared(scope.requestId)?.artifact).toEqual(artifactFor(intake));
        expect(f.database.db.prepare('SELECT * FROM work_delivery_confirmations').all()).toEqual([]);
        expect(f.database.db.prepare('SELECT state FROM work_delivery_attempts').all()).toEqual([{ state: 'handled' }]);
      } finally {
        release.resolve();
        await service.onModuleDestroy();
      }
    },
  );

  it('admits one verified retry ahead of a stalled lookup, then independently replays an exact consumption', async () => {
    const f = workDeliveryFixture();
    const intake = f.envelope;
    const scope = scopeFor(intake);
    const heldLookup = latch();
    const releaseLookup = latch();
    const staged = latch();
    const releaseStage = latch();
    const otherLookup = latch();
    const prepare = vi.fn(async (original: WorkIntakeEnvelope) => {
      staged.resolve();
      await releaseStage.promise;
      return artifactFor(original);
    });
    const invoke = vi.fn(async () => ({ kind: 'handled' as const }));
    const runtime = workRuntimeFixture({ prepare, ready: async () => undefined, invoke });
    const service = new WorkDeliveryService(f.repository, runtime, unavailableWorkRetryIssuer);
    const other = { ...scope, binding: { ...scope.binding, confirmationId: randomUUID() } };
    const stalled = expect(
      service.retryConfirmed(other, allow, async () => {
        heldLookup.resolve();
        await releaseLookup.promise;
        return undefined;
      }),
    ).rejects.toThrow('REGISTER_UNAVAILABLE');
    await heldLookup.promise;
    const firstAccepted = vi.fn();
    const secondAccepted = vi.fn();
    const first = service.retryConfirmed(scope, allow, async () => absenceFor(intake), firstAccepted);
    await staged.promise;
    const second = service.retryConfirmed(
      scope,
      allow,
      async () => {
        otherLookup.resolve();
        return absenceFor(intake);
      },
      secondAccepted,
    );
    const different = expect(service.retryConfirmed(other, allow, async () => absenceFor(intake))).rejects.toThrow(
      'UNCONFIRMED_RETRY',
    );
    try {
      await otherLookup.promise;
      releaseStage.resolve();
      await expect(first).resolves.toMatchObject({ kind: 'accepted', delivery: { receipt: 'confirmed' } });
      await expect(second).resolves.toMatchObject({ kind: 'observed', delivery: { receipt: 'confirmed' } });
      expect(firstAccepted).toHaveBeenCalledTimes(1);
      expect(secondAccepted).not.toHaveBeenCalled();
      await different;
      const after = f.registerSnapshot();
      expect(service.receiveAndQueue(intake, { actor, assertAccess: allow })).toMatchObject({ kind: 'observed' });
      expect(f.registerSnapshot()).toEqual(after);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledTimes(1);
      const attempt = f.database.db.prepare('SELECT attempt_id FROM work_delivery_attempts').get() as {
        attempt_id: string;
      };
      expect(
        f.database.db.prepare('SELECT binding_json, consumed_attempt_id FROM work_delivery_confirmations').all(),
      ).toEqual([{ binding_json: workJson(scope.binding), consumed_attempt_id: attempt.attempt_id }]);
      const offline = new WorkDeliveryService(f.repository, unavailableWorkRuntime, unavailableWorkRetryIssuer);
      const expired = vi.fn(async () => ({ ...absenceFor(intake), deadline: 0 }));
      await expect(offline.retryConfirmed(scope, allow, expired, secondAccepted)).resolves.toMatchObject({
        kind: 'observed',
        delivery: { receipt: 'confirmed' },
      });
      expect(secondAccepted).not.toHaveBeenCalled();
      expect(expired).not.toHaveBeenCalled();
      await expect(
        offline.retryConfirmed(
          scope,
          () => {
            throw new Error('revoked');
          },
          expired,
        ),
      ).rejects.toThrow('REGISTER_UNAVAILABLE');
      const anotherActor = {
        ...scope,
        actor: 'another-actor',
        binding: { ...scope.binding, callerId: 'another-actor' },
      };
      await expect(offline.retryConfirmed(anotherActor, allow, expired)).rejects.toThrow('REGISTER_UNAVAILABLE');
      await expect(offline.retryConfirmed(other, allow, expired)).rejects.toThrow('UNCONFIRMED_RETRY');
      expect(f.registerSnapshot()).toEqual(after);
      releaseLookup.resolve();
      await stalled;
      offline.retireTarget(intake.threadRef, allow);
      await expect(offline.retryConfirmed(scope, allow, expired)).rejects.toThrow('REGISTER_UNAVAILABLE');
    } finally {
      releaseStage.resolve();
      releaseLookup.resolve();
      await stalled;
      await service.onModuleDestroy();
    }
  });

  it('joins verified absence preparation before app.close can close SQLite', async () => {
    const f = workDeliveryFixture();
    const intake = f.envelope;
    const staged = latch();
    const aborted = latch();
    const release = latch();
    const invoke = vi.fn(async () => ({ kind: 'handled' as const }));
    const runtime = workRuntimeFixture({
      async prepare(original, signal) {
        signal.addEventListener('abort', aborted.resolve, { once: true });
        staged.resolve();
        await release.promise;
        return artifactFor(original);
      },
      ready: async () => undefined,
      invoke,
    });
    const service = new WorkDeliveryService(f.repository, runtime, unavailableWorkRetryIssuer);
    const app = await Test.createTestingModule({
      providers: [
        { provide: DatabaseService, useValue: f.database },
        { provide: WorkDeliveryService, useValue: service },
      ],
    }).compile();
    await app.init();
    const before = f.registerSnapshot();
    const failed = expect(
      service.retryConfirmed(scopeFor(intake), allow, async () => absenceFor(intake)),
    ).rejects.toThrow('SHUTTING_DOWN');
    await staged.promise;
    const closed = app.close();
    try {
      await aborted.promise;
      expect(f.database.db.open).toBe(true);
      expect(f.registerSnapshot()).toEqual(before);
      expect(() => service.receiveAndQueue(intake, { actor, assertAccess: allow })).toThrow('SHUTTING_DOWN');
    } finally {
      release.resolve();
      await failed;
      await closed;
    }
    expect(f.database.db.open).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    f.reopen();
    expect(f.registerSnapshot()).toEqual(before);
  });

  it('snapshots the exact request and proof before awaiting preparation', async () => {
    const f = workDeliveryFixture();
    const original = f.envelope;
    const heldOriginal = structuredClone(original);
    const scope = scopeFor(structuredClone(original));
    const confirmed = structuredClone(scope.binding);
    const staged = latch();
    const release = latch();
    const runtime = workRuntimeFixture({
      async prepare(intake) {
        staged.resolve();
        await release.promise;
        return artifactFor(intake);
      },
      ready: async () => undefined,
      invoke: async () => ({ kind: 'handled' }),
    });
    const service = new WorkDeliveryService(f.repository, runtime, unavailableWorkRetryIssuer);
    const authority: WorkPendingRetryAuthority = {
      mode: { kind: 'absent', original: { intake: heldOriginal, assertOriginal: allow } },
      deadline: Date.now() + 60_000,
      assertPendingProof: (snapshot) => {
        expect(snapshot.binding).toEqual(confirmed);
        expect(snapshot.originalIntake).toEqual(original);
        Object.assign(snapshot.binding.threadRef, { threadId: 'guard mutation' });
        Object.assign(snapshot.originalIntake.images[0], { data: 'guard mutation' });
        return true;
      },
    };
    const retry = service.retryConfirmed(
      scope,
      (snapshot) => {
        expect(snapshot.threadRef).toEqual(original.threadRef);
        Object.assign(snapshot.threadRef, { threadId: 'guard mutation' });
        return true;
      },
      async (snapshot) => {
        Object.assign(snapshot.binding, { expectedDeliveryRevision: 991 });
        return authority;
      },
    );
    try {
      await staged.promise;
      Object.assign(scope.threadRef, { threadId: 'caller mutation' });
      Object.assign(heldOriginal.images[0], { data: 'caller mutation' });
      Object.assign(authority, { deadline: 0 });
      release.resolve();
      await expect(retry).resolves.toMatchObject({
        kind: 'accepted',
        delivery: { receipt: 'confirmed', threadRef: original.threadRef },
      });
      expect(f.repository.intake(original.requestId)).toEqual(original);
      expect(f.database.db.prepare('SELECT binding_json FROM work_delivery_confirmations').get()).toEqual({
        binding_json: workJson(confirmed),
      });
    } finally {
      release.resolve();
      await service.onModuleDestroy();
    }
  });

  it.each(['retire', 'cancel'] as const)(
    'leaves no staged rows when verified absent preparation loses to %s',
    async (cause) => {
      const f = workDeliveryFixture();
      const intake = f.envelope;
      const scope = scopeFor(intake);
      const staged = latch();
      const release = latch();
      const invoke = vi.fn(async () => ({ kind: 'handled' as const }));
      const runtime = workRuntimeFixture({
        async prepare(original) {
          staged.resolve();
          await release.promise;
          return artifactFor(original);
        },
        ready: async () => undefined,
        invoke,
      });
      const service = new WorkDeliveryService(f.repository, runtime, unavailableWorkRetryIssuer);
      const failed = expect(service.retryConfirmed(scope, allow, async () => absenceFor(intake))).rejects.toThrow(
        cause === 'retire' ? 'REGISTER_UNAVAILABLE' : 'CONTINUATION_CANCELLED',
      );
      try {
        await staged.promise;
        if (cause === 'retire') service.retireTarget(intake.threadRef, allow);
        const before = f.registerSnapshot();
        const cancellation =
          cause === 'cancel' &&
          expect(service.cancelBeforeSdk(scope.requestId, scope.threadRef)).rejects.toThrow('NOT_FOUND');
        release.resolve();
        await failed;
        if (cancellation) await cancellation;
        expect(invoke).not.toHaveBeenCalled();
        expect(f.registerSnapshot()).toEqual(before);
      } finally {
        release.resolve();
        await service.onModuleDestroy();
      }
    },
  );

  it.each(['throw', 'reject'] as const)(
    'keeps acceptance after revocation and a notification that can %s',
    async (failure) => {
      const f = workDeliveryFixture();
      const intake = f.envelope;
      const scope = scopeFor(intake);
      const ready = latch();
      const release = latch();
      const invoke = vi.fn(async () => ({ kind: 'handled' as const }));
      const runtime = workRuntimeFixture({
        prepare: async (original) => artifactFor(original),
        ready: async () => {
          ready.resolve();
          await release.promise;
        },
        invoke,
      });
      const service = new WorkDeliveryService(f.repository, runtime, unavailableWorkRetryIssuer);
      let revoked = false;
      const authorize = (): true => {
        if (revoked) throw new Error('scope revoked');
        return true;
      };
      let notificationTransaction: boolean | undefined;
      let notificationAttempt: unknown;
      const onAccepted = vi.fn(() => {
        notificationTransaction = f.database.db.inTransaction;
        notificationAttempt = f.database.db.prepare('SELECT state FROM work_delivery_attempts').get();
        if (failure === 'reject') return Promise.reject(new Error('notification lost'));
        throw new Error('notification lost');
      });
      const retry = service.retryConfirmed(
        scope,
        authorize,
        async () => ({
          ...absenceFor(intake),
          assertPendingProof: authorize,
        }),
        onAccepted,
      );
      try {
        await ready.promise;
        expect(onAccepted).toHaveBeenCalledTimes(1);
        expect(notificationTransaction).toBe(false);
        expect(notificationAttempt).toEqual({ state: 'claimed' });
        expect(invoke).not.toHaveBeenCalled();
        expect(f.database.db.prepare('SELECT state FROM work_delivery_attempts').all()).toEqual([{ state: 'claimed' }]);
        expect(
          f.database.db.prepare('SELECT consumed_attempt_id FROM work_delivery_confirmations').get(),
        ).toMatchObject({
          consumed_attempt_id: expect.any(String),
        });
        revoked = true;
        release.resolve();
        await expect(retry).resolves.toMatchObject({ kind: 'accepted', delivery: { receipt: 'confirmed' } });
        expect(invoke).toHaveBeenCalledTimes(1);
        await expect(service.retryConfirmed(scope, authorize, async () => absenceFor(intake))).rejects.toThrow(
          'REGISTER_UNAVAILABLE',
        );
      } finally {
        release.resolve();
        await service.onModuleDestroy();
      }
    },
  );

  it('settles a runtime that exits without claiming, with no acceptance notification', async () => {
    const f = workDeliveryFixture();
    const service = new WorkDeliveryService(
      f.repository,
      {
        assertAvailable: () => undefined,
        run: () => Promise.resolve(),
      },
      unavailableWorkRetryIssuer,
    );
    const notify = vi.fn();
    const before = f.registerSnapshot();
    await expect(
      service.retryConfirmed(scopeFor(f.envelope), allow, async () => absenceFor(f.envelope), notify),
    ).rejects.toThrow('UNCONFIRMED_RETRY');
    expect(notify).not.toHaveBeenCalled();
    expect(f.registerSnapshot()).toEqual(before);
  });
});
