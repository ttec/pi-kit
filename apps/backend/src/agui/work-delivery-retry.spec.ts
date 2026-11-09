import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { WorkIntakeEnvelope, WorkRetryBinding } from '@pi-kit/protocol';
import { workDeliveryFixture } from '../db/work-deliveries.fixture';
import { workJson, type workIntakeSchema } from '../db/work-deliveries.schema';
import { WorkDeliveryService, unavailableWorkRuntime } from './work-delivery.service';

import { workRuntimeFixture } from './work-delivery-runtime.fixture';

const runtime = () =>
  workRuntimeFixture({
    prepare: vi.fn(async (intake) => ({ text: intake.text, images: intake.images, options: intake.options })),
    ready: async () => undefined,
    invoke: vi.fn(async () => ({ kind: 'handled' as const })),
  });
const confirmation = (intake: WorkIntakeEnvelope): WorkRetryBinding => ({
  requestId: intake.requestId,
  threadRef: intake.threadRef,
  callerId: 'authenticated-caller',
  confirmationId: randomUUID(),
  expectedDeliveryRevision: 0,
  previousAttemptId: null,
});
type MutableIntake = ReturnType<typeof workIntakeSchema.parse>;
const changes: [string, (intake: MutableIntake) => void][] = [
  [
    'text',
    (intake) => {
      intake.text = 'substituted';
    },
  ],
  [
    'image',
    (intake) => {
      intake.images[0].data = 'substituted-image';
    },
  ],
  [
    'options',
    (intake) => {
      intake.options.delivery = 'followUp';
    },
  ],
];

describe('retry consent and admission boundaries', () => {
  it.each(['different caller', 'same caller'] as const)(
    'lets valid consent progress while an unissued confirmation from the %s is held',
    async (caller) => {
      const f = workDeliveryFixture();
      const binding = confirmation(f.envelope);
      const invalid = {
        ...binding,
        confirmationId: randomUUID(),
        callerId: caller === 'same caller' ? binding.callerId : 'unconfirmed-caller',
      };
      let release!: () => void;
      let reached!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lookupStarted = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const lookup = vi.fn(async (_callerId: string, confirmationId: string) => {
        if (confirmationId === invalid.confirmationId) {
          reached();
          await held;
          return undefined;
        }
        return { mode: 'absent' as const, binding, originalIntake: f.envelope };
      });
      const runner = runtime();
      const service = new WorkDeliveryService(f.repository, runner, { lookup });
      const denied = service
        .retry(invalid.callerId, invalid, { ...f.envelope, text: 'unconfirmed alteration' })
        .catch((error: Error) => error);
      await lookupStarted;
      try {
        await expect(service.retry(binding.callerId, binding, f.envelope)).resolves.toMatchObject({
          receipt: 'confirmed',
        });
        expect(lookup).toHaveBeenCalledTimes(2);
        expect(runner.invoke).toHaveBeenCalledTimes(1);
        expect(f.repository.intake(binding.requestId)).toEqual(f.envelope);
      } finally {
        release();
        expect(await denied).toMatchObject({ message: 'UNCONFIRMED_RETRY' });
        await service.onModuleDestroy();
      }
    },
  );

  it.each(['original', 'altered'] as const)(
    'checks both envelopes independently when the %s input holds the first valid-confirmation lookup',
    async (firstInput) => {
      const f = workDeliveryFixture();
      const binding = confirmation(f.envelope);
      let release!: () => void;
      let reached!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const lookupStarted = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let calls = 0;
      const lookup = vi.fn(async () => {
        if (++calls === 1) {
          reached();
          await held;
        }
        return { mode: 'absent' as const, binding, originalIntake: f.envelope };
      });
      const runner = runtime();
      const service = new WorkDeliveryService(f.repository, runner, { lookup });
      const altered = { ...f.envelope, text: 'changed under valid confirmation' };
      const first = service
        .retry(binding.callerId, binding, firstInput === 'original' ? f.envelope : altered)
        .catch((error: Error) => error);
      await lookupStarted;
      try {
        const second = service.retry(binding.callerId, binding, firstInput === 'original' ? altered : f.envelope);
        if (firstInput === 'original') await expect(second).rejects.toThrow('ID_CONFLICT');
        else await expect(second).resolves.toMatchObject({ receipt: 'confirmed' });
        expect(lookup).toHaveBeenCalledTimes(2);
      } finally {
        release();
        const settled = await first;
        if (firstInput === 'original') expect(settled).toMatchObject({ receipt: 'confirmed' });
        else expect(settled).toMatchObject({ message: 'ID_CONFLICT' });
        await service.onModuleDestroy();
      }
      expect(runner.invoke).toHaveBeenCalledTimes(1);
      expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 1 });
      expect(f.repository.intake(binding.requestId)).toEqual(f.envelope);
    },
  );

  it('aborts and joins independent consent lookups before closing the unclaimed receipt', async () => {
    const f = workDeliveryFixture();
    const binding = confirmation(f.envelope);
    const other = { ...binding, confirmationId: randomUUID(), callerId: 'other-caller' };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const aborted: string[] = [];
    const lookup = vi.fn(async (_callerId: string, confirmationId: string, signal: AbortSignal) => {
      signal.addEventListener(
        'abort',
        () => {
          aborted.push(confirmationId);
        },
        { once: true },
      );
      await held;
      return undefined;
    });
    const runner = runtime();
    const service = new WorkDeliveryService(f.repository, runner, { lookup });
    service.receive(f.envelope);
    const first = service
      .retry(other.callerId, other, { ...f.envelope, text: 'different input' })
      .catch((error: Error) => error);
    const second = service.retry(binding.callerId, binding).catch((error: Error) => error);
    await Promise.resolve();
    try {
      expect(lookup).toHaveBeenCalledTimes(2);
      let settled = false;
      const closing = service.cancelBeforeSdk(binding.requestId, binding.threadRef).then((result) => {
        settled = true;
        return result;
      });
      expect(aborted.sort()).toEqual([binding.confirmationId, other.confirmationId].sort());
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(f.database.db.open).toBe(true);
      release();
      await expect(closing).resolves.toMatchObject({ status: 'failed', reason: 'CANCELLED_BEFORE_DELIVERY' });
      expect(await first).toMatchObject({ message: 'CONTINUATION_CANCELLED' });
      expect(await second).toMatchObject({ message: 'CONTINUATION_CANCELLED' });
      expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 0 });
      expect(runner.invoke).not.toHaveBeenCalled();
    } finally {
      release();
      await service.onModuleDestroy();
      await Promise.all([first, second]);
    }
  });

  it.each(changes)(
    'rejects changed %s against an independently retained original before reserving absence',
    async (_name, change) => {
      const f = workDeliveryFixture();
      const binding = confirmation(f.envelope);
      const original = structuredClone(f.envelope);
      const altered = structuredClone(f.envelope);
      change(altered);
      const runner = runtime();
      const service = new WorkDeliveryService(f.repository, runner, {
        lookup: async () => ({ mode: 'absent', binding, originalIntake: original }),
      });
      await expect(service.retry(binding.callerId, binding, altered)).rejects.toThrow('ID_CONFLICT');
      expect(f.repository.status(binding.requestId, binding.threadRef).found).toBe(false);
      expect(runner.invoke).not.toHaveBeenCalled();
      await service.retry(binding.callerId, binding, original);
      expect(runner.invoke).toHaveBeenCalledTimes(1);
    },
  );

  it.each(changes)(
    'rejects concurrent changed %s while the original consent lookup is pending',
    async (_name, change) => {
      const f = workDeliveryFixture();
      const binding = confirmation(f.envelope);
      const original = structuredClone(f.envelope);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runner = runtime();
      const service = new WorkDeliveryService(f.repository, runner, {
        lookup: async () => {
          await held;
          return { mode: 'absent', binding, originalIntake: original };
        },
      });
      const first = service.retry(binding.callerId, binding, f.envelope);
      const altered = structuredClone(f.envelope);
      change(altered);
      const second = service.retry(binding.callerId, binding, altered);
      const rejected = expect(second).rejects.toThrow('ID_CONFLICT');
      release();
      await Promise.all([first, rejected]);
      expect(runner.invoke).toHaveBeenCalledTimes(1);
    },
  );

  it('snapshots input before lookup and shares only exact concurrent absence retries', async () => {
    const f = workDeliveryFixture();
    const original = structuredClone(f.envelope);
    const binding = confirmation(original);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = runtime();
    const service = new WorkDeliveryService(f.repository, runner, {
      lookup: async () => {
        await held;
        return { mode: 'absent', binding, originalIntake: original };
      },
    });
    const supplied: MutableIntake = structuredClone(original);
    const first = service.retry(binding.callerId, binding, supplied);
    supplied.text = 'mutated after call';
    supplied.images[0].data = 'mutated image';
    supplied.options.delivery = 'followUp';
    const second = service.retry(binding.callerId, binding, original);
    release();
    expect(await first).toEqual(await second);
    expect(f.repository.intake(original.requestId)).toEqual(original);
    expect(runner.prepare).toHaveBeenCalledTimes(1);
    expect(runner.invoke).toHaveBeenCalledTimes(1);
  });

  it('checks a different concurrent retry mode independently and rejects mismatched issued consent', async () => {
    const f = workDeliveryFixture();
    const binding = confirmation(f.envelope);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lookup = vi.fn(async () => {
      await held;
      return { mode: 'absent' as const, binding, originalIntake: f.envelope };
    });
    const runner = runtime();
    const service = new WorkDeliveryService(f.repository, runner, { lookup });
    const first = service.retry(binding.callerId, binding, f.envelope);
    const second = expect(service.retry(binding.callerId, binding)).rejects.toThrow('UNCONFIRMED_RETRY');
    release();
    await Promise.all([first, second]);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(runner.invoke).toHaveBeenCalledTimes(1);
  });

  it.each(['received', 'absent'] as const)(
    'rejects issued %s consent for the other requested mode without mutation',
    async (mode) => {
      const f = workDeliveryFixture();
      const binding = confirmation(f.envelope);
      const runner = runtime();
      const service = new WorkDeliveryService(f.repository, runner, {
        lookup: async () => (mode === 'received' ? { mode, binding } : { mode, binding, originalIntake: f.envelope }),
      });
      await expect(
        service.retry(binding.callerId, binding, mode === 'received' ? f.envelope : undefined),
      ).rejects.toThrow('UNCONFIRMED_RETRY');
      expect(f.repository.status(binding.requestId, binding.threadRef).found).toBe(false);
      expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_confirmations').get()).toEqual({ n: 0 });
      expect(runner.prepare).not.toHaveBeenCalled();
    },
  );

  it('rechecks the full stored original at consumption and consumed replay, on a reopened receipt connection', () => {
    const f = workDeliveryFixture();
    const binding = confirmation(f.envelope);
    f.repository.reserveAbsentRetry(f.envelope, {
      mode: 'absent',
      binding,
      originalIntake: structuredClone(f.envelope),
    });
    f.repository.bindPrepared(binding.requestId, { text: 'prepared', images: [], options: f.envelope.options });
    // Inject damaged internal evidence after reservation, independently of the caller envelope.
    const corrupt = () =>
      f.database.db
        .prepare('UPDATE work_delivery_confirmations SET original_intake_json = ?')
        .run(workJson({ ...f.envelope, fileRefs: ['another-file.txt'] }));
    corrupt();
    f.reopen();
    expect(() => f.repository.retry(binding)).toThrow('ID_CONFLICT');
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 0 });
    f.database.db.prepare('UPDATE work_delivery_confirmations SET original_intake_json = ?').run(workJson(f.envelope));
    const claim = f.repository.retry(binding);
    expect(claim.consumption).toBe('first');
    corrupt();
    f.reopen();
    expect(() => f.repository.retry(binding)).toThrow('ID_CONFLICT');
    expect(() => f.repository.retryReplay(binding)).toThrow('ID_CONFLICT');
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 1 });
  });

  it('keeps a reserved absent retry unconsumed without runtime and later replays its committed consumption read-only', async () => {
    const f = workDeliveryFixture();
    const original = structuredClone(f.envelope);
    const binding = confirmation(original);
    const issuer = { lookup: async () => ({ mode: 'absent' as const, binding, originalIntake: original }) };
    const unavailable = new WorkDeliveryService(f.repository, unavailableWorkRuntime, issuer);
    await expect(unavailable.retry(binding.callerId, binding, original)).rejects.toThrow('not installed');
    f.reopen();
    expect(f.database.db.prepare('SELECT consumed_attempt_id FROM work_delivery_confirmations').get()).toEqual({
      consumed_attempt_id: null,
    });
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 0 });
    expect(f.repository.queued()).toEqual([]);
    const runner = runtime();
    const available = new WorkDeliveryService(f.repository, runner, issuer);
    const delivered = await available.retry(binding.callerId, binding, original);
    expect(runner.invoke).toHaveBeenCalledTimes(1);
    f.reopen();
    const replay = new WorkDeliveryService(f.repository, unavailableWorkRuntime, issuer);
    const witness = f.database.db.prepare('SELECT record_json FROM work_delivery_continuity').get();
    expect(await replay.retry(binding.callerId, binding, original)).toEqual(delivered);
    expect(f.database.db.prepare('SELECT record_json FROM work_delivery_continuity').get()).toEqual(witness);
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 1 });
    f.repository.tombstone(original.requestId);
    f.reopen();
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_confirmations').get()).toEqual({ n: 0 });
    expect(f.database.db.prepare('SELECT intake_json FROM work_deliveries').get()).toEqual({ intake_json: '{}' });
  });

  it('leaves a prepared queued row eligible across reopen when the runtime is unavailable', async () => {
    const f = workDeliveryFixture();
    f.repository.receive(f.envelope);
    f.repository.queue(f.envelope.requestId, 0);
    f.repository.bindPrepared(f.envelope.requestId, { text: 'prepared', images: [], options: f.envelope.options });
    f.reopen();
    const service = new WorkDeliveryService(f.repository, unavailableWorkRuntime, { lookup: async () => undefined });
    await expect(service.drain()).rejects.toThrow();
    f.reopen();
    f.repository.recover();
    expect(f.repository.queued()).toEqual([f.envelope]);
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 0 });
  });

  it('does not consume a retry confirmation with the default runtime, including after reopen', async () => {
    const f = workDeliveryFixture();
    f.repository.receive(f.envelope);
    const failed = f.repository.failBeforeClaim(f.envelope.requestId, 0, 'REJECTED');
    f.repository.bindPrepared(f.envelope.requestId, { text: 'prepared', images: [], options: f.envelope.options });
    const binding = { ...confirmation(f.envelope), expectedDeliveryRevision: failed.deliveryRevision };
    f.repository.storeConfirmation(binding);
    f.reopen();
    const service = new WorkDeliveryService(f.repository, unavailableWorkRuntime, {
      lookup: async () => ({ mode: 'received', binding }),
    });
    await expect(service.retry(binding.callerId, binding)).rejects.toThrow();
    f.reopen();
    expect(f.database.db.prepare('SELECT consumed_attempt_id FROM work_delivery_confirmations').get()).toEqual({
      consumed_attempt_id: null,
    });
    expect(f.database.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_attempts').get()).toEqual({ n: 0 });
    expect(f.repository.status(binding.requestId, binding.threadRef)).toMatchObject({
      delivery: { status: 'failed', retry: 'sameIdAfterConfirmation' },
    });
  });

  it('scrubs both local operational roles while preserving the separate voice handoff and tombstone', () => {
    const f = workDeliveryFixture();
    const voice = f.voice();
    f.repository.receive(f.envelope, voice.sender);
    const history = f.database.db.prepare('SELECT * FROM voice_history').all();
    const identity = f.database.db
      .prepare('SELECT request_id, owner_instance_id, thread_id, intake_hash FROM work_deliveries')
      .get();
    f.repository.tombstone(f.envelope.requestId);
    f.reopen();
    const receiver = f.database.db
      .prepare('SELECT intake_json, intake_hash, owner_instance_id, thread_id FROM work_deliveries')
      .get() as { intake_json: string; intake_hash: string };
    const sender = f.database.db.prepare('SELECT intake_json, voice_chat_ref_json FROM work_sender_intents').get() as {
      intake_json: string;
      voice_chat_ref_json: string;
    };
    expect(receiver.intake_json).toBe('{}');
    expect(sender.intake_json).toBe('{}');
    expect(receiver.intake_hash).toHaveLength(64);
    expect(
      f.database.db.prepare('SELECT request_id, owner_instance_id, thread_id, intake_hash FROM work_deliveries').get(),
    ).toEqual(identity);
    expect(JSON.parse(sender.voice_chat_ref_json)).toEqual(voice.ref);
    expect(f.database.db.prepare('SELECT * FROM voice_history').all()).toEqual(history);
    expect(() => f.repository.senderStatus(f.envelope.requestId, f.envelope.threadRef)).toThrow('TOMBSTONED');
    expect(() => f.repository.receive(f.envelope, voice.sender)).toThrow('TOMBSTONED');
    expect(() => f.repository.receive({ ...f.envelope, text: 'changed' }, voice.sender)).toThrow('TOMBSTONED');
    expect(() => f.repository.status(f.envelope.requestId, f.envelope.threadRef)).toThrow('TOMBSTONED');
    expect(() => f.repository.prepareSender(f.envelope, voice.sender)).toThrow('TOMBSTONED');
    expect(() =>
      f.repository.reserveAbsentRetry(f.envelope, {
        mode: 'absent',
        binding: confirmation(f.envelope),
        originalIntake: f.envelope,
      }),
    ).toThrow('TOMBSTONED');
  });
});
