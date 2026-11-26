import { expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
vi.mock('./work-delivery-host', () => ({ WorkDeliveryHost: class {} }));
vi.mock('./work-delivery.service', () => ({ WorkDeliveryService: class {} }));
vi.mock('./work-peer-delivery', () => ({ WorkPeerDelivery: class {} }));
vi.mock('./agui.service', () => ({ AguiService: class {} }));
vi.mock('../peers/history-access.service', () => ({ HistoryAccessService: class {} }));
vi.mock('../app/authenticated-request', () => ({
  authenticatedRequest: () => ({ identity: { kind: 'local' }, signal: new AbortController().signal }),
}));
import { WorkDeliveryController } from './work-delivery.controller';
it('attaches the stream observer before an immediate ordinary handoff event', async () => {
  const order: string[] = [];
  const events: unknown[] = [];
  const intake = {
    requestId: '22222222-2222-4222-8222-222222222222',
    threadRef: { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'work' },
    text: 'exact',
    options: { delivery: 'steer' as const },
    images: [],
    fileRefs: [],
    chips: [],
  };
  let observer: { next(event: unknown): void } | undefined;
  const delivery = {
    receiveAndQueue: vi.fn(async () => {
      order.push('admit');
      return { kind: 'accepted' };
    }),
    dispatchAccepted: vi.fn(async () => {
      order.push('dispatch');
      observer!.next({ type: 'RUN_STARTED' });
    }),
  };
  const agui = {
    openTrackedRun: vi.fn(async (_body: unknown, _signal: AbortSignal, accept: (agent: never) => unknown) => {
      order.push('open');
      accept({} as never);
      return new globalThis.Response(null);
    }),
    observeTrackedRun: vi.fn(
      (
        _request: string,
        _run: string,
        _agent: unknown,
        stream: { next(event: unknown): void; subscribe(listener: (event: unknown) => void): unknown },
      ) => {
        order.push('observe');
        observer = stream;
        stream.subscribe((event) => events.push(event));
      },
    ),
  };
  const controller = new WorkDeliveryController(
    { assertAvailable: () => {}, ownsTarget: async () => true } as never,
    delivery as never,
    agui as never,
    { forRequest: () => ({ authorize: () => ({ principalId: 'owner' }) }) } as never,
    {} as never,
  );
  const response = { status: vi.fn(), setHeader: vi.fn(), end: vi.fn() };
  await controller.run({} as Request, response as unknown as Response, { v: 2, runId: intake.requestId, intake });
  expect(order).toEqual(['admit', 'open', 'observe', 'dispatch']);
  expect(events).toEqual([{ type: 'RUN_STARTED' }]);
  expect(response.end).toHaveBeenCalled();
});
