import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkDeliveryService } from '../agui/work-delivery.service';
import type { BackendConfig } from '../app/config';
import { ContractSerializerInterceptor, ContractValidationPipe } from '../contract';
import { PiSessionService, QueueStaleError } from '../pi/pi-session.service';
import { QueueController } from './queue.controller';

const threadRef = { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'work' };
const queueEntryId = '22222222-2222-4222-8222-222222222222';
const target = { threadRef, queueEntryId, expectedRevision: 8 };
const legacy = { kind: 'followUp', index: 0, text: 'queued fixture' };
const plain = { steering: [], followUp: [] };
const tracked = {
  steering: [],
  followUp: [legacy.text],
  tracked: {
    threadRef,
    revision: target.expectedRevision,
    entries: [
      {
        queueEntryId,
        requestId: '33333333-3333-4333-8333-333333333333',
        kind: legacy.kind,
        text: legacy.text,
      },
    ],
  },
  trackedRows: { steering: [], followUp: [queueEntryId] },
};

let app: INestApplication | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start() {
  const sessions = {
    queue: vi.fn(() => tracked),
    editTrackedQueue: vi.fn(async () => tracked),
    promoteQueued: vi.fn(async () => plain),
    removeQueued: vi.fn(async () => plain),
    mergeQueued: vi.fn(async () => plain),
    clearQueued: vi.fn(async () => plain),
  };
  const editor = { assertAccepted: vi.fn(), commit: vi.fn() };
  const module = await Test.createTestingModule({
    controllers: [QueueController],
    providers: [
      { provide: PiSessionService, useValue: sessions },
      { provide: WorkDeliveryService, useValue: { queueEditor: () => editor } },
    ],
  }).compile();
  app = module.createNestApplication({ logger: false });
  app.useGlobalPipes(new ContractValidationPipe());
  app.useGlobalInterceptors(new ContractSerializerInterceptor(new Reflector(), { dev: true } as BackendConfig));
  await app.listen(0, '127.0.0.1');
  const url = `${await app.getUrl()}/threads/work/queue`;
  const post = (action: string, body?: unknown) =>
    fetch(`${url}/${action}`, {
      method: 'POST',
      ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  return { url, post, sessions, editor };
}

it.each(['merge', 'clear'] as const)(
  'retains legacy %s and accepts only exact commands on the tracked route',
  async (kind) => {
    const { post, sessions, editor } = await start();
    for (const body of [undefined, {}]) {
      const result = await post(kind, body);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual(plain);
    }
    expect(sessions[`${kind}Queued`]).toHaveBeenCalledTimes(2);
    expect(sessions.editTrackedQueue).not.toHaveBeenCalled();
    for (const body of [
      undefined,
      {},
      { kind, target: { queueEntryId } },
      { kind, target: { ...target, expectedRevision: -1 } },
      { kind, target: { ...target, index: 0 } },
    ]) {
      const result = await post('tracked', body);
      expect(result.status).toBe(400);
      await result.text();
    }
    expect(sessions[`${kind}Queued`]).toHaveBeenCalledTimes(2);
    expect(sessions.editTrackedQueue).not.toHaveBeenCalled();
    const result = await post('tracked', { kind, target });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(tracked);
    expect(sessions.editTrackedQueue).toHaveBeenCalledExactlyOnceWith('work', { kind, target }, editor);
  },
);

it('round-trips the tracked queue and keeps the old positional and new replacement targets distinct', async () => {
  const { url, post, sessions, editor } = await start();
  expect(await (await fetch(url)).json()).toEqual(tracked);
  sessions.removeQueued.mockRejectedValueOnce(new QueueStaleError());
  const rejected = await post('remove', legacy);
  expect(rejected.status).toBe(409);
  await rejected.text();
  expect(sessions.removeQueued).toHaveBeenCalledExactlyOnceWith('work', legacy);
  expect(sessions.editTrackedQueue).not.toHaveBeenCalled();
  for (const body of [
    legacy,
    { kind: 'replace', target },
    { kind: 'replace', target, text: '   ' },
    { kind: 'replace', target, text: 'new', index: 0 },
  ]) {
    const bad = await post('tracked', body);
    expect(bad.status).toBe(400);
    await bad.text();
  }
  expect(sessions.editTrackedQueue).not.toHaveBeenCalled();
  const text = '  revised message\n';
  const replaced = await post('tracked', { kind: 'replace', target, text });
  expect(replaced.status).toBe(200);
  expect(await replaced.json()).toEqual(tracked);
  expect(sessions.editTrackedQueue).toHaveBeenCalledExactlyOnceWith('work', { kind: 'replace', target, text }, editor);
});

it('a route set with only the original handlers cannot silently run a tracked bulk command', async () => {
  const trackedEdit = QueueController.prototype.trackedEdit;
  const path = Reflect.getMetadata(PATH_METADATA, trackedEdit) as string;
  expect(path).toBe('threads/:id/queue/tracked');
  Reflect.deleteMetadata(PATH_METADATA, trackedEdit);
  try {
    const { post, sessions } = await start();
    const command = { kind: 'merge', target };
    const missing = await post('tracked', command);
    expect(missing.status).toBe(404);
    await missing.text();
    expect(sessions.mergeQueued).not.toHaveBeenCalled();
    expect(sessions.editTrackedQueue).not.toHaveBeenCalled();

    // The actual old handler ignores bodies, which is why the tracked client uses a different route.
    const old = await post('merge', command);
    expect(old.status).toBe(200);
    expect(await old.json()).toEqual(plain);
    expect(sessions.mergeQueued).toHaveBeenCalledExactlyOnceWith('work');
  } finally {
    Reflect.defineMetadata(PATH_METADATA, path, trackedEdit);
  }
});
