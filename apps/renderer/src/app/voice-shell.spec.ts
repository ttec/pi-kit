import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BackendService, provideMockApi, voiceRoutingCreate, voiceRoutingRead } from '@pi-kit/api';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { EnvironmentsStore, ToastStore, UiStore } from '@pi-kit/data-access';
import { Language } from '@pi-kit/i18n';
import {
  VOICE_CONTRACT_HASHES,
  VoiceWorkDeliverySavedStatusSchema,
  VoiceWorkDeliverySendSchema,
  VoiceWorkProposalDecisionSchema,
  VoiceWorkProposalRequestSchema,
  type VoiceChatRef,
  type VoiceRoutingCreateSchema,
} from '@pi-kit/protocol';
import { VoiceSettingsSources } from '@pi-kit/settings/api';
import { OpenWorkbench, ThreadsStore } from '@pi-kit/threads/api';
import { ShellStore } from './shell.store';
import { VoiceDesktopSurface, VoiceWorkTargetObservation } from './voice-conversation-adapters';
import { VoiceShell } from './voice-shell';
import { VoiceShellCatalog } from './voice-shell-catalog';
import { DesktopVoiceWorkRouting } from './voice-work-routing';
import type { z } from 'zod';

const owner = '11111111-1111-4111-8111-111111111111';
const peer = '22222222-2222-4222-8222-222222222222';
const ref: VoiceChatRef = { instanceId: owner, voiceChatId: '33333333-3333-4333-8333-333333333333' };
const session = { sessionId: '44444444-4444-4444-8444-444444444444', generation: 1, voiceChatRef: ref };
const threadRef = { instanceId: owner, threadId: 'existing-work' };
const workChat = {
  chatRef: { type: 'work', ...threadRef },
  projectRef: { instanceId: owner, cwd: '/projects/example' },
  status: { type: 'work', activity: 'idle', runActive: false, queuedCount: 0 },
  instanceName: 'Local',
  projectName: 'Example',
  title: 'Existing work',
};
const contract = VOICE_CONTRACT_HASHES.find(({ name }) => name === 'C-D')!;
const deliveryEnvironment = {
  instanceId: owner,
  name: 'Local',
  protocolVersion: 1,
  workDelivery: { state: 'ready', version: contract.version, sha256: contract.sha256, operations: ['voice'] },
};

describe('desktop voice shell', () => {
  const openVoiceChat = vi.fn();
  const closeVoiceView = vi.fn();
  const openThread = vi.fn();
  const open = vi.fn();
  const navigate = vi.fn();
  const start = vi.fn();
  const closePanel = vi.fn();
  const active = signal({ session });
  let hasPersistentTarget = false;
  let pauseVisibleAssignments: Promise<void> | undefined;
  const createWork = vi.fn<(body: z.input<typeof VoiceRoutingCreateSchema>) => unknown>();
  const routingReply = ({ call }: { call: { op: string; callId: string; params: { filter?: string } } }) => ({
    v: 1,
    ok: true,
    callId: call.callId,
    result: {
      items:
        call.op === 'listInstances'
          ? [{ instanceId: owner, name: 'Local' }]
          : call.op === 'findChats'
            ? [workChat]
            : hasPersistentTarget && call.op === 'listWorkingChats' && call.params.filter === 'visible'
              ? [
                  {
                    isCurrent: true,
                    use: 'selected',
                    chat: workChat,
                    lastSuccessfulAction: { kind: 'select', at: '2026-01-01T00:00:00.000Z' },
                  },
                ]
              : [],
    },
  });
  const readRouting = vi.fn(async (body: Parameters<typeof routingReply>[0]) => {
    if (body.call.op === 'listWorkingChats' && body.call.params.filter === 'visible') await pauseVisibleAssignments;
    return routingReply(body);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    active.set({ session });
    hasPersistentTarget = false;
    pauseVisibleAssignments = undefined;
    TestBed.configureTestingModule({
      providers: [
        VoiceShell,
        DesktopVoiceWorkRouting,
        ...provideMockApi([
          [voiceRoutingRead, readRouting, ({ body }) => [body]],
          [voiceRoutingCreate, createWork, ({ body }) => [body]],
        ]),
        { provide: Language, useValue: { t: (key: string) => key, code: () => 'en' } },
        {
          provide: VoiceConversationStore,
          useValue: {
            active,
            phase: signal('connected'),
            savedView: signal({ ref }),
            openVoiceChat,
            closeVoiceView,
            start,
          },
        },
        { provide: VoiceShellCatalog, useValue: { refresh: vi.fn(), chats: signal([]) } },
        { provide: VoiceSettingsSources, useValue: {} },
        { provide: ShellStore, useValue: { openThread } },
        { provide: EnvironmentsStore, useValue: { ownerId: () => owner, context: { remote: false }, navigate } },
        { provide: ToastStore, useValue: { show: vi.fn() } },
        { provide: UiStore, useValue: { closePanel } },
        { provide: OpenWorkbench, useValue: { open } },
        { provide: ThreadsStore, useValue: { threads: signal([]) } },
      ],
    });
  });

  it('opens saved history without starting audio', () => {
    TestBed.inject(VoiceShell).openVoiceChat(ref);
    expect(openVoiceChat).toHaveBeenCalledWith(ref);
    expect(start).not.toHaveBeenCalled();
  });

  it('loads the work target catalog for the selected voice chat without a manual refresh', async () => {
    const routing = TestBed.inject(DesktopVoiceWorkRouting);
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).access).toBe('ready'));
    expect(readRouting).toHaveBeenCalledWith(expect.objectContaining({ source: ref }));
    expect(readRouting).toHaveBeenCalledWith(
      expect.objectContaining({
        call: expect.objectContaining({ op: 'findChats', params: expect.objectContaining({ instanceId: owner }) }),
      }),
    );
  });

  it('refreshes the saved target only when the current session reports a new target revision', async () => {
    const routing = TestBed.inject(DesktopVoiceWorkRouting);
    const observation = TestBed.inject(VoiceWorkTargetObservation);
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).access).toBe('ready'));
    readRouting.mockClear();
    hasPersistentTarget = true;
    observation.current.set({ session: { ...session, generation: 2 }, revision: 'a'.repeat(64) });
    TestBed.tick();
    expect(readRouting).not.toHaveBeenCalled();

    observation.current.set({ session, revision: 'a'.repeat(64) });
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).target).toEqual({ status: 'ready', chat: workChat }));
    readRouting.mockClear();
    observation.current.set({ session, revision: 'a'.repeat(64) });
    TestBed.tick();
    expect(readRouting).not.toHaveBeenCalled();
  });

  it('ignores an in-flight target refresh after takeover of the same voice chat', async () => {
    const routing = TestBed.inject(DesktopVoiceWorkRouting);
    const observation = TestBed.inject(VoiceWorkTargetObservation);
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).access).toBe('ready'));
    readRouting.mockClear();
    const refresh = vi.spyOn(routing, 'refresh');
    hasPersistentTarget = true;
    let release!: () => void;
    pauseVisibleAssignments = new Promise<void>((resolve) => {
      release = resolve;
    });
    observation.current.set({ session, revision: 'a'.repeat(64) });
    TestBed.tick();
    await vi.waitFor(() =>
      expect(readRouting).toHaveBeenCalledWith(
        expect.objectContaining({
          call: expect.objectContaining({
            op: 'listWorkingChats',
            params: expect.objectContaining({ filter: 'visible' }),
          }),
        }),
      ),
    );
    active.set({ session: { ...session, generation: 2 } });
    release();
    await expect(refresh.mock.results[0].value).resolves.toBe(false);
    expect(routing.activity(ref).target.status).toBe('none');
  });

  it('checks an uncertain work-chat creation with the original request and title', async () => {
    createWork
      .mockRejectedValueOnce(new Error('Reply lost'))
      .mockImplementationOnce(({ callId }) => ({ v: 1, callId, ok: true, result: { threadRef } }));
    const routing = TestBed.inject(DesktopVoiceWorkRouting);
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).access).toBe('ready'));
    await routing.createWork(ref, 'New task');
    expect(routing.activity(ref).creation).toEqual({ status: 'unknown', title: 'New task' });
    await routing.createWork(ref, 'Changed title');
    const [first, second] = createWork.mock.calls.map(([body]) => body);
    expect(second.source).toEqual(ref);
    expect(second.params).toEqual(first.params);
    expect(second.params.title).toBe('New task');
    expect(second.callId).not.toBe(first.callId);
    await vi.waitFor(() => expect(routing.activity(ref).access).toBe('ready'));
    expect(routing.activity(ref).target.status).toBe('none');
    expect(routing.activity(ref).creation).toEqual({
      status: 'created',
      title: 'New task',
      target: { type: 'work', ...threadRef },
    });
    expect(openThread).not.toHaveBeenCalled();
  });

  it('observes a stored handoff after the voice session has ended without sending new work', async () => {
    const requestId = '44444444-4444-4444-8444-444444444444';
    const backendFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/instance') return Response.json(deliveryEnvironment);
      if (path !== '/api/voice-work-delivery/saved-status') throw new Error(`Unexpected request to ${path}`);
      const { source, call } = VoiceWorkDeliverySavedStatusSchema.parse(JSON.parse(init!.body as string));
      expect(source).toEqual(ref);
      expect(call.params).toEqual({ requestId, threadRef });
      return Response.json({
        v: 1,
        callId: call.callId,
        ok: true,
        result: {
          found: true,
          delivery: {
            requestId,
            threadRef,
            deliveryRevision: 2,
            receipt: 'confirmed',
            receiptAt: '2026-01-01T00:00:00.000Z',
            status: 'visible',
            visibleAt: '2026-01-01T00:00:01.000Z',
            messageId: 'visible-message',
            retry: 'notNeeded',
          },
        },
      });
    });
    TestBed.overrideProvider(BackendService, { useValue: { fetch: backendFetch } });
    TestBed.overrideProvider(VoiceConversationStore, {
      useValue: {
        active: signal(undefined),
        phase: signal('idle'),
        savedView: signal({ ref, history: { items: [{ handoff: { requestId, threadRef } }] } }),
      },
    });
    const routing = TestBed.inject(DesktopVoiceWorkRouting);
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).access).toBe('ready'));
    TestBed.tick();
    await vi.waitFor(() =>
      expect(routing.activity(ref).receipts.map(({ delivery }) => delivery.status)).toEqual(['visible']),
    );
    expect(routing.activity(ref).canDelegate).toBe(false);
    expect(backendFetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/instance',
      '/api/voice-work-delivery/saved-status',
    ]);
  });

  it('sends an explicit handoff to the shown destination while leaving persistent selection alone', async () => {
    const session = { voiceChatRef: ref, sessionId: '55555555-5555-4555-8555-555555555555', generation: 1 };
    const handle = 'a'.repeat(64);
    const post = vi.fn();
    const backendFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/instance') return Response.json(deliveryEnvironment);
      if (path !== '/api/voice-work-delivery/send') throw new Error(`Unexpected request to ${path}`);
      const sent = VoiceWorkDeliverySendSchema.parse(JSON.parse(init!.body as string));
      post(sent);
      return Response.json({
        v: 1,
        callId: sent.call.callId,
        ok: true,
        result: {
          requestId: sent.call.params.requestId,
          threadRef,
          deliveryRevision: 1,
          receipt: 'confirmed',
          receiptAt: '2026-01-01T00:00:00.000Z',
          status: 'unknown',
          reason: 'AWAITING_DISPATCH',
          retry: 'notNeeded',
        },
      });
    });
    TestBed.overrideProvider(BackendService, { useValue: { fetch: backendFetch } });
    TestBed.overrideProvider(VoiceDesktopSurface, { useValue: { handle: () => handle } });
    TestBed.overrideProvider(VoiceConversationStore, {
      useValue: { active: signal({ session }), phase: signal('connected'), savedView: signal({ ref }) },
    });
    const routing = TestBed.inject(DesktopVoiceWorkRouting);
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).canDelegate).toBe(true));
    const destination = routing.activity(ref).candidates[0].chatRef;
    expect(routing.activity(ref).target.status).toBe('none');
    expect(await routing.sendWork(ref, destination, 'Inspect this change')).toBe('recorded');
    expect(routing.activity(ref).target.status).toBe('none');
    expect(post).toHaveBeenCalledExactlyOnceWith({
      handle,
      session,
      call: {
        v: 1,
        callId: expect.any(String),
        op: 'sendChatMessage',
        params: { requestId: expect.any(String), target: threadRef, text: 'Inspect this change', delivery: 'steer' },
      },
    });
  });

  it('shows a live work proposal and only observes the original delivery after a lost approval reply', async () => {
    hasPersistentTarget = true;
    const session = { voiceChatRef: ref, sessionId: '55555555-5555-4555-8555-555555555555', generation: 1 };
    const handle = 'a'.repeat(64);
    const proposal = {
      requestId: '44444444-4444-4444-8444-444444444444',
      text: 'Inspect this change',
      target: { threadRef, title: workChat.title },
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    };
    const decided = vi.fn();
    const observed = vi.fn();
    const backendFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/instance')
        return Response.json({
          ...deliveryEnvironment,
          workDelivery: { ...deliveryEnvironment.workDelivery, operations: ['voice', 'proposal'] },
        });
      const body = JSON.parse(init!.body as string);
      if (path === '/api/voice-work-delivery/proposal') {
        expect(VoiceWorkProposalRequestSchema.parse(body)).toEqual({ handle, session });
        return Response.json({ proposal });
      }
      if (path === '/api/voice-work-delivery/proposal-decision') {
        decided(VoiceWorkProposalDecisionSchema.parse(body));
        throw new Error('Reply lost');
      }
      if (path === '/api/voice-work-delivery/saved-status') {
        const { source, call } = VoiceWorkDeliverySavedStatusSchema.parse(body);
        observed(source, call.params);
        return Response.json({ v: 1, callId: call.callId, ok: true, result: { found: false, ...call.params } });
      }
      throw new Error(`Unexpected request to ${path}`);
    });
    TestBed.overrideProvider(BackendService, { useValue: { fetch: backendFetch } });
    TestBed.overrideProvider(VoiceDesktopSurface, { useValue: { handle: () => handle } });
    TestBed.overrideProvider(VoiceConversationStore, {
      useValue: { active: signal({ session }), phase: signal('connected'), savedView: signal({ ref }) },
    });
    const routing = TestBed.inject(DesktopVoiceWorkRouting);
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).access).toBe('ready'));
    TestBed.tick();
    await vi.waitFor(() => expect(routing.activity(ref).proposal).toEqual(proposal));
    expect(routing.activity(ref).canApproveProposal).toBe(true);
    expect(decided).not.toHaveBeenCalled();
    await routing.decideProposal(ref, proposal.requestId, 'approve');
    await routing.decideProposal(ref, proposal.requestId, 'approve');
    expect(decided).toHaveBeenCalledExactlyOnceWith({
      handle,
      session,
      requestId: proposal.requestId,
      decision: 'approve',
    });
    expect(observed).toHaveBeenCalledExactlyOnceWith(ref, { requestId: proposal.requestId, threadRef });
    expect(routing.activity(ref).proposal).toBeUndefined();
    expect(routing.activity(ref).proposalDecision).toBe('unknown');
    expect(backendFetch.mock.calls.some(([path]) => path === '/api/voice-work-delivery/send')).toBe(false);
  });

  it('shows same-owner work in this view and leaves the active voice session untouched', async () => {
    await TestBed.inject(VoiceShell).openWork({ type: 'work', instanceId: owner, threadId: 'same' });
    expect(closeVoiceView).toHaveBeenCalledOnce();
    expect(openThread).toHaveBeenCalledWith('same');
    expect(open).not.toHaveBeenCalled();
  });

  it('opens remote work in an independent workbench without changing the original selection', async () => {
    await TestBed.inject(VoiceShell).openWork({ type: 'work', instanceId: peer, threadId: 'same' });
    expect(open).toHaveBeenCalledWith({ instanceId: peer, threadId: 'same' });
    expect(navigate).not.toHaveBeenCalled();
    expect(openThread).not.toHaveBeenCalled();
    expect(closeVoiceView).not.toHaveBeenCalled();
  });
});
