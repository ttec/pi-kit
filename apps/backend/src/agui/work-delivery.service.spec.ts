import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import { workDeliveryFixture } from '../db/work-deliveries.fixture';
import { WorkDeliveriesRepository } from '../db/work-deliveries.repository';
import { WorkDeliveryRuntime, WorkDeliveryService, WorkRetryIssuer } from './work-delivery.service';
import type { WorkRetryBinding } from '@pi-kit/protocol';
import { randomUUID } from 'node:crypto';
import { ConfigModule } from '../app/config.module';
import { CONFIG } from '../app/config.token';
import { SecretStoreModule } from '../secrets/secrets.module';
import { SECRET_STORE } from '../secrets/tokens';
import { DbModule } from '../db/db.module';
import { InstanceRepository } from '../db/instance.repository';
import { unavailableWorkRuntime, unavailableWorkRetryIssuer, type WorkRuntimeResult } from './work-delivery.service';

describe('durable delivery continuation ownership', () => {
  it('boots the actual DbModule and delivery service on an existing unenrolled installation while legacy metadata remains usable', async () => {
    const f = workDeliveryFixture(false);
    const owner = f.envelope.threadRef.instanceId;
    f.database.db.prepare('INSERT INTO settings VALUES (?, ?)').run('legacy-setting', '{"kept":true}');
    f.close();
    const app = await Test.createTestingModule({
      imports: [ConfigModule, SecretStoreModule, DbModule],
      providers: [
        WorkDeliveryService,
        { provide: WorkDeliveryRuntime, useValue: unavailableWorkRuntime },
        { provide: WorkRetryIssuer, useValue: unavailableWorkRetryIssuer },
      ],
    })
      .overrideProvider(CONFIG)
      .useValue({
        dataDir: f.dataDir,
        token: 'synthetic-test-token',
        port: 12345,
        host: '127.0.0.1',
        origins: [],
        dev: false,
        defaultCwd: f.root,
      })
      .overrideProvider(SECRET_STORE)
      .useValue({ available: () => false, protected: false, label: 'unavailable test store' })
      .compile();
    try {
      await app.init();
      const database = app.get(DatabaseService);
      expect(app.get(InstanceRepository).instanceId).toBe(owner);
      expect(database.db.prepare("SELECT value_json FROM settings WHERE key = 'legacy-setting'").get()).toEqual({
        value_json: '{"kept":true}',
      });
      database.db.prepare('INSERT INTO settings VALUES (?, ?)').run('legacy-write', 'true');
      expect(() => app.get(WorkDeliveryService).receive(f.envelope)).toThrow('REGISTER_UNAVAILABLE');
      expect(database.db.prepare("SELECT value_json FROM settings WHERE key = 'legacy-write'").get()).toEqual({
        value_json: 'true',
      });
    } finally {
      await app.close();
    }
  });

  it.each(['preparation', 'claimed'] as const)(
    'joins %s before real app.close closes SQLite and never starts a late SDK call',
    async (boundary) => {
      const f = workDeliveryFixture();
      let reached!: () => void;
      const atBoundary = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const holdUntilAbort = (signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          reached();
          signal.addEventListener(
            'abort',
            () => {
              expect(f.database.db.open).toBe(true);
              resolve();
            },
            { once: true },
          );
        });
      const invoke = vi.fn(async () => ({ kind: 'handled' as const }));
      const runtime: WorkDeliveryRuntime = {
        assertAvailable: () => undefined,
        async prepare(intake, signal) {
          if (boundary === 'preparation') await holdUntilAbort(signal);
          return { text: intake.text, images: [...intake.images], options: { ...intake.options } };
        },
        async ready(_claim, signal) {
          if (boundary === 'claimed') await holdUntilAbort(signal);
        },
        invoke,
      };
      const service = new WorkDeliveryService(f.repository, runtime, { lookup: async () => undefined });
      const app = await Test.createTestingModule({
        providers: [
          { provide: DatabaseService, useValue: f.database },
          { provide: WorkDeliveriesRepository, useValue: f.repository },
          { provide: WorkDeliveryRuntime, useValue: runtime },
          { provide: WorkRetryIssuer, useValue: { lookup: async () => undefined } },
          { provide: WorkDeliveryService, useValue: service },
        ],
      }).compile();
      service.receive(f.envelope);
      service.queue(f.envelope.requestId, 0);
      const pending = service.drain();
      const settled = pending.catch(() => undefined);
      await atBoundary;
      expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({
        n: boundary === 'claimed' ? 1 : 0,
      });
      await app.close();
      await settled;
      expect(invoke).not.toHaveBeenCalled();
      expect(f.database.db.open).toBe(false);
      expect(() => service.receive({ ...f.envelope, requestId: '60000000-0000-4000-8000-000000000001' })).toThrow(
        'SHUTTING_DOWN',
      );
      f.reopen();
      f.repository.recover();
      expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toMatchObject({
        found: true,
        delivery: { status: boundary === 'claimed' ? 'unknown' : 'queued' },
      });
    },
  );

  it('coalesces drain races without preparing or invoking twice', async () => {
    const f = workDeliveryFixture();
    const runtime: WorkDeliveryRuntime = {
      assertAvailable: () => undefined,
      prepare: vi.fn(async (intake) => ({
        text: intake.text,
        images: [...intake.images],
        options: { ...intake.options },
      })),
      ready: async () => undefined,
      invoke: vi.fn(async () => ({ kind: 'handled' as const })),
    };
    const service = new WorkDeliveryService(f.repository, runtime, { lookup: async () => undefined });
    service.receive(f.envelope);
    service.queue(f.envelope.requestId, 0);
    await Promise.all([service.drain(), service.drain()]);
    expect(runtime.prepare).toHaveBeenCalledTimes(1);
    expect(runtime.invoke).toHaveBeenCalledTimes(1);
    expect(service.receive(f.envelope)).toMatchObject({ status: 'unknown', retry: 'blockedUnknown' });
    await service.onModuleDestroy();
  });

  it('does not grant retry consent from a schema-valid caller confirmation', async () => {
    const f = workDeliveryFixture();
    const runtime: WorkDeliveryRuntime = {
      assertAvailable: () => undefined,
      prepare: vi.fn(),
      ready: vi.fn(),
      invoke: vi.fn(),
    };
    const service = new WorkDeliveryService(f.repository, runtime, { lookup: async () => undefined });
    const input = {
      requestId: f.envelope.requestId,
      threadRef: f.envelope.threadRef,
      callerId: 'caller',
      confirmationId: randomUUID(),
      expectedDeliveryRevision: 0,
      previousAttemptId: null,
    };
    await expect(service.retry('caller', input, f.envelope)).rejects.toThrow('UNCONFIRMED_RETRY');
    expect(runtime.prepare).not.toHaveBeenCalled();
    expect(runtime.invoke).not.toHaveBeenCalled();
    expect(f.repository.status(input.requestId, input.threadRef).found).toBe(false);
    await service.onModuleDestroy();
  });

  it('joins and durably fences its actual pre-SDK predecessor before an explicitly confirmed retry', async () => {
    const f = workDeliveryFixture();
    let ready!: () => void;
    const held = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let readiness = 0;
    const runtime: WorkDeliveryRuntime = {
      assertAvailable: () => undefined,
      prepare: vi.fn(async (intake) => ({
        text: 'once prepared',
        images: [...intake.images],
        options: { ...intake.options },
      })),
      ready: async (_claim, signal) => {
        if (++readiness === 1)
          await new Promise<void>((resolve) => {
            ready();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
      },
      invoke: vi.fn(async () => ({ kind: 'handled' as const })),
    };
    const callerId = 'authenticated-caller';
    const service = new WorkDeliveryService(f.repository, runtime, {
      lookup: async () => ({ mode: 'received', binding: issued }),
    });
    service.receive(f.envelope);
    service.queue(f.envelope.requestId, 0);
    const draining = service.drain().catch(() => undefined);
    await held;
    const failed = await service.cancelBeforeSdk(f.envelope.requestId, f.envelope.threadRef);
    await draining;
    expect(failed).toMatchObject({ status: 'failed', retry: 'sameIdAfterConfirmation' });
    expect(runtime.invoke).not.toHaveBeenCalled();
    const previous = f.database.db.prepare('SELECT attempt_id FROM work_delivery_attempts').get() as {
      attempt_id: string;
    };
    const issued: WorkRetryBinding = {
      requestId: f.envelope.requestId,
      threadRef: f.envelope.threadRef,
      callerId,
      confirmationId: randomUUID(),
      expectedDeliveryRevision: failed.deliveryRevision,
      previousAttemptId: previous.attempt_id,
    };
    await service.retry(callerId, issued);
    expect(runtime.prepare).toHaveBeenCalledTimes(1);
    expect(runtime.invoke).toHaveBeenCalledTimes(1);
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 2 });
    await expect(service.cancelBeforeSdk(f.envelope.requestId, f.envelope.threadRef)).rejects.toThrow('UNSAFE_ATTEMPT');
    await service.onModuleDestroy();
  });

  it('settles an SDK-owned continuation before SQLite closes, retaining unresolved recovery', async () => {
    const f = workDeliveryFixture();
    let invoked!: () => void;
    const atSdk = new Promise<void>((resolve) => {
      invoked = resolve;
    });
    const runtime: WorkDeliveryRuntime = {
      assertAvailable: () => undefined,
      prepare: async (intake) => ({ text: intake.text, images: [...intake.images], options: { ...intake.options } }),
      ready: async () => undefined,
      invoke: vi.fn(
        (_claim, signal) =>
          new Promise<WorkRuntimeResult>((resolve) => {
            invoked();
            signal.addEventListener(
              'abort',
              () => {
                expect(f.database.db.open).toBe(true);
                resolve({ kind: 'handled' });
              },
              { once: true },
            );
          }),
      ),
    };
    const service = new WorkDeliveryService(f.repository, runtime, { lookup: async () => undefined });
    const app = await Test.createTestingModule({
      providers: [
        { provide: DatabaseService, useValue: f.database },
        { provide: WorkDeliveryService, useValue: service },
      ],
    }).compile();
    service.receive(f.envelope);
    service.queue(f.envelope.requestId, 0);
    const pending = service.drain().catch(() => undefined);
    await atSdk;
    await app.close();
    await pending;
    expect(runtime.invoke).toHaveBeenCalledTimes(1);
    f.reopen();
    f.repository.recover();
    expect(f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toMatchObject({
      found: true,
      delivery: { status: 'unknown', retry: 'blockedUnknown' },
    });
  });
});
