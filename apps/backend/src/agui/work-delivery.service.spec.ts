import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkIntakeEnvelope } from '@pi-kit/protocol';
vi.mock('../db/database.service', () => ({ DatabaseService: class {} }));
import type { DatabaseService } from '../db/database.service';
import { AsyncSqlite } from '../db/async-sqlite';
import { VoiceHistoryRepository } from '../db/voice-history.repository';
import { VoiceSessionWriteGuard } from '../db/voice-session-write-guard';
import { WorkDeliveriesRepository } from '../db/work-deliveries.repository';
import { WorkDeliveryRejected, type WorkGuard, type ReceiverScope } from '../db/work-deliveries.schema';
import { WorkDeliveryService, type WorkRuntimeRun } from './work-delivery.service';
const connections: AsyncSqlite[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map(async (db) => await db.close()));
});
const intake: WorkIntakeEnvelope = {
  requestId: '22222222-2222-4222-8222-222222222222',
  threadRef: { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'work' },
  text: '  exact\n',
  options: { delivery: 'steer' },
  images: [],
  fileRefs: [],
  chips: [],
};
const scope = { actor: 'owner', requestId: intake.requestId, threadRef: intake.threadRef };
const guard: WorkGuard<ReceiverScope> = async () => true as const;
async function fixture(run: (work: WorkRuntimeRun) => Promise<void> = async (work) => work.accepted('submitted')) {
  const db = await AsyncSqlite.open(':memory:');
  connections.push(db);
  await db.exec(
    'CREATE TABLE work_deliveries(request_id TEXT PRIMARY KEY); CREATE TABLE work_sender_intents(request_id TEXT PRIMARY KEY);',
  );
  await db.exec(readFileSync(new URL('../db/migrations/0024_work_delivery_observations.sql', import.meta.url), 'utf8'));
  const database = { db } as DatabaseService;
  const history = new VoiceHistoryRepository(database, new VoiceSessionWriteGuard(database, { now: () => Date.now() }));
  const repository = new WorkDeliveriesRepository(database, history);
  const runtime = { run: vi.fn(run) };
  const service = new WorkDeliveryService(repository, runtime);
  return { db, repository, runtime, service };
}
describe('ordinary Work request observations', () => {
  it('attaches the caller before dispatch and repeats only observe the retained ID', async () => {
    const seen: WorkRuntimeRun[] = [];
    const f = await fixture(async (work) => {
      seen.push(work);
      work.accepted('submitted');
    });
    expect(
      (await f.service.receiveAndQueue(intake, { actor: scope.actor, assertAccess: guard, source: 'voice' })).kind,
    ).toBe('accepted');
    expect(f.runtime.run).not.toHaveBeenCalled();
    await f.service.dispatchAccepted(intake);
    expect(seen[0].intake).toEqual(intake);
    expect(seen[0].source).toBe('voice');
    expect((await f.service.receiveAndQueue(intake, { actor: scope.actor, assertAccess: guard })).kind).toBe(
      'observed',
    );
    expect(await f.service.statusForCaller(scope, guard)).toMatchObject({
      found: true,
      delivery: { status: 'submitted' },
    });
    expect(f.runtime.run).toHaveBeenCalledTimes(1);
  });
  it('rejects conflicting text or target and denies a different actor', async () => {
    const f = await fixture();
    await f.service.receiveAndQueue(intake, { actor: scope.actor, assertAccess: guard });
    for (const input of [
      { ...intake, text: 'changed' },
      { ...intake, threadRef: { ...intake.threadRef, threadId: 'other' } },
    ])
      await expect(f.service.receiveAndQueue(input, { actor: scope.actor, assertAccess: guard })).rejects.toMatchObject(
        { code: 'ID_CONFLICT' },
      );
    await expect(f.service.statusForCaller({ ...scope, actor: 'other' }, guard)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      f.service.statusForCaller(scope, async () => {
        throw new Error('denied');
      }),
    ).rejects.toThrow('denied');
    expect(f.runtime.run).not.toHaveBeenCalled();
  });
  it('never dispatches on restart or status reads and allows an explicit same-ID resend', async () => {
    const f = await fixture(async () => {
      throw new Error('reply lost');
    });
    await f.service.receiveAndQueue(intake, { actor: scope.actor, assertAccess: guard });
    await f.service.dispatchAccepted(intake);
    expect(await f.service.statusForCaller(scope, guard)).toMatchObject({
      found: true,
      delivery: { status: 'unknown' },
    });
    await f.service.recover();
    await f.service.statusForCaller(scope, guard);
    expect(f.runtime.run).toHaveBeenCalledTimes(1);
    f.runtime.run.mockImplementation(async (work) => work.accepted('submitted'));
    expect(await f.service.resend(scope, guard)).toMatchObject({
      requestId: intake.requestId,
      threadRef: intake.threadRef,
      status: 'submitted',
    });
    expect(f.runtime.run.mock.calls[1][0].intake.text).toBe(intake.text);
  });
  it('keeps legacy IDs historical and ignores stale observations', async () => {
    const f = await fixture();
    await f.db.prepare('INSERT INTO work_deliveries VALUES (?)').run(intake.requestId);
    await expect(f.service.receiveAndQueue(intake, { actor: scope.actor, assertAccess: guard })).rejects.toMatchObject({
      code: 'REGISTER_UNAVAILABLE',
    });
    await f.db.prepare('DELETE FROM work_deliveries').run();
    await f.service.receiveAndQueue(intake, { actor: scope.actor, assertAccess: guard });
    await f.service.dispatchAccepted(intake);
    expect(
      await f.repository.observeSender({
        requestId: scope.requestId,
        threadRef: scope.threadRef,
        deliveryRevision: 0,
        status: 'unknown',
        reason: 'REPLY_LOST',
      }),
    ).toMatchObject({ status: 'submitted' });
  });
  it('reports a known missing target as pre-handoff failure and allocates a new ID for new work', async () => {
    const f = await fixture(async () => {
      throw new WorkDeliveryRejected('NOT_FOUND');
    });
    await f.service.receiveAndQueue(intake, { actor: scope.actor, assertAccess: guard });
    await f.service.dispatchAccepted(intake);
    expect(await f.service.statusForCaller(scope, guard)).toMatchObject({
      delivery: { status: 'failed', reason: 'TARGET_UNAVAILABLE' },
    });
    expect(
      (
        await f.service.receiveAndQueue(
          { ...intake, requestId: '33333333-3333-4333-8333-333333333333' },
          { actor: scope.actor, assertAccess: guard },
        )
      ).kind,
    ).toBe('accepted');
  });
});
