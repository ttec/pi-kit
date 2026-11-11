import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Language } from '@pi-kit/i18n';
import type {
  HistoryPage,
  SessionRef,
  SessionStatusView,
  VoiceChatRef,
  VoiceSurfaceCapturePort,
} from '@pi-kit/protocol';
import type { BrowserVoiceAudioState } from './audio/voice-audio-adapter';
import { VoiceConversationStore } from './voice-conversation.store';
import {
  VoiceConversationAudio,
  VoiceConversationControl,
  VoiceConversationHistory,
  type VoiceConversationObservation,
} from './voice-conversation-ports';
import { VoiceSurfaceCapture } from './voice-surface-capture';

const A = { instanceId: '10000000-0000-4000-8000-000000000001', voiceChatId: '20000000-0000-4000-8000-000000000001' };
const B = { ...A, voiceChatId: '20000000-0000-4000-8000-000000000002' };
const remote = { ...A, instanceId: '10000000-0000-4000-8000-000000000002' };

const session = (voiceChatRef: VoiceChatRef, generation = 1): SessionRef => ({
  voiceChatRef,
  sessionId: crypto.randomUUID(),
  generation,
});
const connected = (session: SessionRef): SessionStatusView => ({ session, state: 'connected', statusRevision: 2 });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const ok = <Result>(result: Result) => ({ v: 1 as const, ok: true as const, callId: crypto.randomUUID(), result });
const page = (ref: VoiceChatRef, text = ref.voiceChatId): HistoryPage => ({
  chatRef: { ...ref, type: 'voice' },
  snapshotId: 'history',
  items: [{ id: 'message', sourceEntryId: 'message', role: 'assistant', type: 'message', text }],
});

function takeoverChallenge(outgoing: SessionRef): Awaited<ReturnType<VoiceConversationControl['start']>> {
  return {
    v: 1,
    callId: crypto.randomUUID(),
    ok: false,
    error: {
      code: 'SESSION_CONFLICT',
      message: 'Already connected',
      recovery: 'refreshSession',
      context: {
        kind: 'sessionConflict',
        current: connected(outgoing),
        takeover: { token: 'opaque-test-challenge', expiresAt: new Date(Date.now() + 30_000).toISOString() },
      },
    },
  };
}

function fixture(policy = {}, initialAudioState: BrowserVoiceAudioState = { phase: 'active' }) {
  const events = new Map<string, (event: VoiceConversationObservation) => void>();
  const audioStates: Parameters<VoiceConversationAudio['create']>[1][] = [];
  const audioPorts: VoiceSurfaceCapturePort[] = [];
  const start = vi.fn<VoiceConversationControl['start']>(async (params) =>
    ok({ kind: 'assigned', startId: params.startId, status: connected(session(params.voiceChatRef)) }),
  );
  const end = vi.fn<VoiceConversationControl['end']>(async (session, params) =>
    ok({ endId: params.endId, status: { ...connected(session), state: 'ended', statusRevision: 4 } }),
  );
  const submit = vi.fn<VoiceConversationControl['submit']>(async (_session, params) =>
    ok({ inputId: params.inputId, inputStatus: 'stored', messageId: 'message', historySeq: 2 }),
  );
  const heartbeat = vi.fn<VoiceConversationControl['heartbeat']>(async (session) => connected(session));
  const status = vi.fn<VoiceConversationControl['status']>();
  const control: VoiceConversationControl = {
    start,
    end,
    status,
    heartbeat,
    submit,
    observe: (session, receive) => {
      events.set(session.sessionId, receive);
      return () => undefined;
    },
  };
  const read = vi.fn<VoiceConversationHistory['read']>(async (ref) => ({
    history: page(ref),
    target: { type: 'work', instanceId: ref.instanceId, threadId: ref.voiceChatId },
    policy,
  }));
  const close = vi.fn();
  const flushCapture = vi.fn(async () => true);
  const reconnect = vi.fn<() => Promise<void>>(async () => undefined);
  const setMicMuted = vi.fn<(muted: boolean) => void>();
  const setPlaybackMuted = vi.fn<(muted: boolean) => void>();
  const create = vi.fn<VoiceConversationAudio['create']>((capture, publish) => {
    audioPorts.push(capture);
    audioStates.push(publish);
    const claim = capture.acquire('liveVoice');
    expect(claim).toBeDefined();
    return {
      start: async () => publish(initialAudioState),
      close: () => {
        close();
        claim?.release();
      },
      flushCapture,
      reconnect,
      setMicMuted,
      setPlaybackMuted,
    };
  });
  TestBed.configureTestingModule({
    providers: [
      { provide: Language, useValue: { t: (key: string) => key } },
      { provide: VoiceConversationControl, useValue: control },
      { provide: VoiceConversationHistory, useValue: { read } },
      { provide: VoiceConversationAudio, useValue: { create } },
    ],
  });
  const store = TestBed.inject(VoiceConversationStore);
  const capture = TestBed.inject(VoiceSurfaceCapture);
  return {
    store,
    capture,
    events,
    audioStates,
    audioPorts,
    start,
    end,
    read,
    status,
    heartbeat,
    submit,
    create,
    close,
    flushCapture,
    reconnect,
    setMicMuted,
    setPlaybackMuted,
  };
}

describe('shell voice conversation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it('keeps separate mute choices and the last started thread after stopping', async () => {
    const f = fixture();
    await f.store.start(A);
    f.store.setMicMuted(true);
    expect(f.store.micMuted()).toBe(true);
    expect(f.store.playbackMuted()).toBe(false);
    expect(f.setMicMuted).toHaveBeenLastCalledWith(true);
    expect(f.setPlaybackMuted).toHaveBeenLastCalledWith(false);
    f.store.setPlaybackMuted(true);
    f.store.setMicMuted(false);
    expect(f.setPlaybackMuted).toHaveBeenLastCalledWith(true);
    expect(f.store.micMuted()).toBe(false);
    await f.store.openVoiceChat(B);
    await f.store.end();
    expect(f.store.active()).toBeUndefined();
    expect(f.store.lastStartedChat()).toEqual(A);
    await f.store.resume(A);
    expect(f.setPlaybackMuted).toHaveBeenLastCalledWith(true);
  });

  it('reconnects serially with bounded delays and falls back to a manual retry of the same session', async () => {
    const f = fixture();
    await f.store.start(A);
    const active = f.store.active();
    const fail = () => f.audioStates[0]({ phase: 'reconnect-required', issue: 'connection-lost' });
    const first = deferred<undefined>();
    f.reconnect.mockImplementationOnce(async () => {
      fail();
      return first.promise;
    });
    f.reconnect.mockImplementation(async () => fail());
    fail();
    expect(f.store.audioState().phase).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(499);
    expect(f.reconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.reconnect).toHaveBeenCalledTimes(1);
    expect(f.store.reconnectAudio()).toBeUndefined();
    first.resolve(undefined);
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.reconnect).toHaveBeenCalledTimes(3);
    expect(f.store.audioState()).toEqual({ phase: 'reconnect-required', issue: 'connection-lost' });
    expect(f.store.active()).toEqual(active);
    expect(f.start).toHaveBeenCalledTimes(1);
    f.reconnect.mockImplementationOnce(async () => f.audioStates[0]({ phase: 'active' }));
    await f.store.reconnectAudio();
    expect(f.store.audioState().phase).toBe('active');
    expect(f.store.active()).toEqual(active);
  });

  it('recovers automatically and cancels a scheduled retry when stopped', async () => {
    const f = fixture();
    await f.store.start(A);
    const active = f.store.active();
    const fail = () => f.audioStates[0]({ phase: 'reconnect-required', issue: 'connection-lost' });
    f.reconnect.mockImplementationOnce(async () => f.audioStates[0]({ phase: 'active' }));
    fail();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.reconnect).toHaveBeenCalledTimes(1);
    expect(f.store.audioState().phase).toBe('active');
    expect(f.store.active()).toEqual(active);
    fail();
    expect(f.store.audioState().phase).toBe('reconnecting');
    await f.store.end();
    fail();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.reconnect).toHaveBeenCalledTimes(1);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.store.lastStartedChat()).toEqual(A);
  });

  it('exhausts the retry budget when reopened lanes fail before audio stabilizes', async () => {
    const f = fixture();
    await f.store.start(A);
    const fail = () => f.audioStates[0]({ phase: 'reconnect-required', issue: 'missing-frames' });
    f.reconnect.mockImplementation(async () => f.audioStates[0]({ phase: 'active' }));
    for (const delay of [500, 1000, 2000]) {
      fail();
      await vi.advanceTimersByTimeAsync(delay);
      expect(f.store.audioState().phase).toBe('active');
      await vi.advanceTimersByTimeAsync(10_000);
    }
    fail();
    expect(f.store.audioState().phase).toBe('reconnect-required');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.reconnect).toHaveBeenCalledTimes(3);

    await f.store.reconnectAudio();
    await vi.advanceTimersByTimeAsync(15_000);
    fail();
    expect(f.store.audioState().phase).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(500);
    expect(f.reconnect).toHaveBeenCalledTimes(5);
  });

  it('ends the provider session when its first audio admission exhausts all retries', async () => {
    const fault = { phase: 'reconnect-required', issue: 'device-denied' } as const;
    const f = fixture({}, fault);
    f.reconnect.mockImplementation(async () => f.audioStates[0](fault));
    await f.store.start(A);
    const active = f.store.active()?.session;
    expect(f.store.audioState().phase).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(3499);
    expect(f.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.reconnect).toHaveBeenCalledTimes(3);
    expect(f.end).toHaveBeenCalledExactlyOnceWith(
      active,
      expect.objectContaining({ reason: 'failure' }),
      expect.anything(),
    );
    expect(f.store.active()).toBeUndefined();
    expect(f.store.issue()).toBe('audioFailed');
    expect(f.store.lastStartedChat()).toEqual(A);
  });

  it('keeps A active across local, remote and work views, then explicitly switches and resumes A', async () => {
    const f = fixture();
    await f.store.start(A);
    const activeA = f.store.active()?.session;
    expect(activeA?.voiceChatRef).toEqual(A);

    await f.store.openVoiceChat(B);
    expect(f.store.savedView()?.ref).toEqual(B);
    await f.store.openVoiceChat(remote);
    expect(f.store.savedView()?.ref).toEqual(remote);
    f.store.closeVoiceView(); // The work view lives in ThreadsStore.
    expect(f.store.active()?.session).toEqual(activeA);
    expect(f.store.active()?.target?.threadId).toEqual(A.voiceChatId);
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.end).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.create).toHaveBeenCalledTimes(1);

    const save = deferred<Awaited<ReturnType<VoiceConversationControl['end']>>>();
    f.end.mockReturnValueOnce(save.promise);
    const switching = f.store.start(B);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.end).toHaveBeenCalledWith(activeA, expect.objectContaining({ reason: 'chatSwitch' }), expect.anything());
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.flushCapture).toHaveBeenCalledTimes(1);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.audioPorts[0].acquire('liveVoice')).toBeUndefined();
    expect(f.capture.acquire('dictation')).toBeUndefined();
    save.resolve(
      ok({
        endId: f.end.mock.calls[0][1].endId,
        status: { ...connected(activeA!), state: 'ended', statusRevision: 4 },
      }),
    );
    await switching;
    expect(f.audioPorts[0].acquire('liveVoice')).toBeUndefined();
    expect(f.store.active()?.session.voiceChatRef).toEqual(B);
    expect(f.store.active()?.target?.threadId).toEqual(B.voiceChatId);

    await f.store.openVoiceChat(A);
    expect(f.store.savedView()?.history?.items[0].text).toEqual(A.voiceChatId);
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.create).toHaveBeenCalledTimes(2);
    await f.store.resume(A);
    expect(f.store.active()?.session.voiceChatRef).toEqual(A);
    expect(f.store.active()?.target?.threadId).toEqual(A.voiceChatId);
    expect(f.store.active()?.history?.items[0].text).toEqual(A.voiceChatId);
  });

  it('updates the visible transcript from confirmed history while keeping the live session', async () => {
    const f = fixture();
    await f.store.start(A);
    await f.store.openVoiceChat(A);
    const active = f.store.active()?.session;
    expect(active).toBeDefined();
    if (!active) return;
    f.read.mockClear();
    f.read.mockResolvedValueOnce({ history: page(A, 'New confirmed transcript') });
    f.events.get(active.sessionId)?.({ type: 'historyChanged', session: active, transcriptAdded: true });
    expect(f.store.savedView()?.status).toBe('ready');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.store.savedView()?.history?.items[0].text).toBe('New confirmed transcript');
    expect(f.store.active()?.session).toEqual(active);
  });

  it('scopes live captions to the selected exact session and retains only stored fragments at stop', async () => {
    const f = fixture();
    await f.store.openVoiceChat(A);
    await f.store.start(A);
    const active = f.store.active()!.session;
    const observe = f.events.get(active.sessionId)!;
    const emit = (seq: number, text: string, ref = active, phase: 'partial' | 'final' = 'partial') =>
      observe({
        type: 'captionUpdated',
        session: ref,
        seq,
        payload: {
          role: 'user',
          utteranceId: 'speech',
          text,
          revision: seq,
          phase,
          blockOrder: 0,
          fragmentOrder: 0,
        },
      });

    f.read.mockClear();
    emit(1, 'Start');
    emit(2, 'Start again');
    emit(3, 'Wrong session', { ...active, generation: active.generation + 1 });
    emit(1, 'Duplicate');
    expect(f.store.selectedLiveTranscript()?.fragments.get('speech')?.caption?.text).toBe('Start again');
    expect(f.read).not.toHaveBeenCalled();
    await f.store.openVoiceChat(B);
    expect(f.store.selectedLiveTranscript()).toBeUndefined();
    await f.store.openVoiceChat(A);
    expect(f.store.selectedLiveTranscript()?.fragments.get('speech')?.caption?.text).toBe('Start again');

    const ending = f.store.end();
    emit(3, 'Late partial');
    expect(f.store.selectedLiveTranscript()?.fragments.get('speech')?.caption?.text).toBe('Start again');
    emit(4, 'Start again, please.', active, 'final');
    observe({
      v: 1,
      eventId: crypto.randomUUID(),
      session: active,
      seq: 5,
      type: 'transcriptStored',
      payload: { utteranceId: 'speech', revision: 4, messageId: 'saved-speech', historySeq: 2 },
    });
    expect(f.store.selectedLiveTranscript()?.fragments.get('speech')?.caption?.text).toBe('Start again, please.');
    await ending;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.selectedLiveTranscript()).toMatchObject({ retired: true });
    expect(f.store.selectedLiveTranscript()?.fragments.get('speech')?.stored?.messageId).toBe('saved-speech');
    emit(6, 'Revoked session', active, 'final');
    expect(f.store.selectedLiveTranscript()?.fragments.get('speech')?.caption?.text).toBe('Start again, please.');
  });

  it('keeps the confirmed transcript while a disjoint live page is bridged across older reads', async () => {
    const f = fixture();
    await f.store.start(A);
    const active = f.store.active()!.session;
    const history = (ids: string[], nextCursor?: string): HistoryPage => {
      const baseline = page(A);
      return { ...baseline, items: ids.map((id) => ({ ...baseline.items[0], id, text: id })), nextCursor };
    };
    const bridge = deferred<Awaited<ReturnType<VoiceConversationHistory['read']>>>();
    f.read.mockClear();
    f.read
      .mockResolvedValueOnce({ history: history(['2', '3'], 'before-2') })
      .mockResolvedValueOnce({ history: history(['6', '7'], 'before-6') })
      .mockReturnValueOnce(bridge.promise)
      .mockResolvedValueOnce({ history: history(['1']) })
      .mockResolvedValueOnce({ history: history(['3', '4'], 'before-3') });
    await f.store.openVoiceChat(A);
    f.events.get(active.sessionId)?.({ type: 'historyChanged', session: active, transcriptAdded: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.savedView()?.history?.items.map(({ id }) => id)).toEqual(['2', '3']);
    expect(f.read.mock.calls[2][2]).toEqual({ cursor: 'before-6' });
    await f.store.loadOlderVoiceHistory();
    expect(f.store.savedView()?.history?.items.map(({ id }) => id)).toEqual(['1', '2', '3']);
    bridge.resolve({ history: history(['5'], 'before-5') });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.read.mock.calls[4][2]).toEqual({ cursor: 'before-5' });
    expect(f.store.savedView()?.history?.items.map(({ id }) => id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(f.store.savedView()?.history?.nextCursor).toBeUndefined();
  });

  it('cleans up a late assignment after cancellation without touching the next attempt', async () => {
    const f = fixture();
    const late = deferred<Awaited<ReturnType<VoiceConversationControl['start']>>>();
    f.start.mockReturnValueOnce(late.promise);
    const starting = f.store.start(A);
    await vi.advanceTimersByTimeAsync(0);
    const startId = f.start.mock.calls[0][0].startId;
    f.store.cancelStart();
    await f.store.start(B);
    const activeB = f.store.active()?.session;
    const stale = session(A);
    late.resolve(ok({ kind: 'assigned', startId, status: connected(stale) }));
    await starting;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.active()?.session).toEqual(activeB);
    expect(f.end).toHaveBeenCalledWith(stale, expect.objectContaining({ reason: 'failure' }), expect.anything());
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.capture.acquire('dictation')).toBeUndefined();
  });

  it('declines takeover without sending the challenge, ending the owner, or opening audio', async () => {
    const f = fixture();
    const owner = session(A);
    f.start.mockResolvedValueOnce(takeoverChallenge(owner));
    await f.store.start(A);
    expect(f.store.phase()).toBe('takeover');
    expect(f.store.takeoverExpiresAt()).toBe(Date.now() + 30_000);
    expect(f.store.active()).toBeUndefined();
    f.store.declineTakeover();
    await f.store.confirmTakeover();
    expect(f.store.issue()).toBe('takeoverDeclined');
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.start.mock.calls[0][0].takeover).toBeUndefined();
    expect(f.end).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    const dictation = f.capture.acquire('dictation');
    expect(dictation).toBeDefined();
    dictation?.release();
  });

  it('waits for a replayed assignment after a confirmed takeover reservation', async () => {
    const f = fixture();
    const owner = session(A);
    const replacement = session(A, 2);
    f.start.mockResolvedValueOnce(takeoverChallenge(owner));
    f.start.mockImplementationOnce(async ({ startId }) =>
      ok({ kind: 'reserved', startId, status: { ...connected(owner), state: 'ending' } }),
    );
    f.start.mockImplementationOnce(async ({ startId }) =>
      ok({ kind: 'assigned', startId, status: connected(replacement) }),
    );
    await f.store.start(A);
    const confirming = f.store.confirmTakeover();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.active()).toBeUndefined();
    expect(f.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    await confirming;
    const [initial, confirmation, replay] = f.start.mock.calls.map(([params]) => params);
    expect(confirmation.startId).toBe(initial.startId);
    expect(replay).toEqual(confirmation);
    expect(f.status).not.toHaveBeenCalled();
    expect(f.end).not.toHaveBeenCalled();
    expect(f.store.active()?.session).toEqual(replacement);
    expect(f.create).toHaveBeenCalledTimes(1);
  });

  it('reconciles a cancelled reservation using its original challenge and ends only its assignment', async () => {
    const f = fixture();
    const outgoing = session(A);
    const replacement = session(A, 2);
    f.start.mockResolvedValueOnce(takeoverChallenge(outgoing));
    f.start.mockImplementationOnce(async ({ startId }) =>
      ok({ kind: 'reserved', startId, status: { ...connected(outgoing), state: 'ending' } }),
    );
    f.start.mockImplementationOnce(async ({ startId }) =>
      ok({ kind: 'assigned', startId, status: connected(replacement) }),
    );
    await f.store.start(A);
    const confirming = f.store.confirmTakeover();
    await vi.advanceTimersByTimeAsync(0);
    f.store.cancelStart();
    expect(f.store.reconcilingStart()).toBe(true);
    await f.store.start(B);
    await confirming;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.start.mock.calls[2][0]).toEqual(f.start.mock.calls[1][0]);
    expect(f.end).toHaveBeenCalledExactlyOnceWith(
      replacement,
      expect.objectContaining({ reason: 'failure' }),
      expect.anything(),
    );
    expect(f.store.issue()).toBe('cancelled');
    expect(f.store.reconcilingStart()).toBe(false);
    expect(f.store.active()).toBeUndefined();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('bounds an observed end deadline and does not start a replacement on that result', async () => {
    const f = fixture();
    await f.store.start(A);
    const deadline = new Date(Date.now() + 1000).toISOString();
    f.end.mockImplementation(async (ref, params) =>
      ok({
        endId: params.endId,
        status: { ...connected(ref), state: 'ending' },
        endingDeadline: deadline,
      }),
    );
    const switching = f.store.start(B);
    await vi.advanceTimersByTimeAsync(1000);
    await switching;
    expect(f.store.issue()).toBe('endTimedOut');
    expect(f.store.active()).toBeUndefined();
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(f.flushCapture).toHaveBeenCalledTimes(1);
    expect(new Set(f.end.mock.calls.map(([, params]) => params.endId)).size).toBe(1);
    const released = f.capture.acquire('dictation');
    expect(released).toBeDefined();
    released?.release();
  });

  it('replays a proven reservation through a lost reply and transient stale overlap', async () => {
    const f = fixture();
    const outgoing = session(A);
    const replacement = session(A, 2);
    const lost = deferred<Awaited<ReturnType<VoiceConversationControl['start']>>>();
    f.start.mockResolvedValueOnce(takeoverChallenge(outgoing));
    f.start.mockImplementationOnce(async ({ startId }) =>
      ok({ kind: 'reserved', startId, status: { ...connected(outgoing), state: 'ending' } }),
    );
    f.start.mockReturnValueOnce(lost.promise);
    f.start.mockRejectedValueOnce(new Error('Connection interrupted'));
    f.start.mockResolvedValueOnce({
      v: 1,
      ok: false,
      callId: crypto.randomUUID(),
      error: { code: 'SESSION_STALE', message: 'Start is still in flight', recovery: 'refreshSession' },
    });
    f.start.mockImplementationOnce(async ({ startId }) =>
      ok({ kind: 'assigned', startId, status: connected(replacement) }),
    );
    await f.store.start(A);
    const confirmation = f.store.confirmTakeover();
    await vi.advanceTimersByTimeAsync(250);
    expect(f.start).toHaveBeenCalledTimes(3);
    f.store.cancelStart();
    await confirmation;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.start.mock.calls.slice(1).map(([params]) => params)).toEqual(Array(5).fill(f.start.mock.calls[1][0]));
    expect(f.end).toHaveBeenCalledExactlyOnceWith(
      replacement,
      expect.objectContaining({ reason: 'failure' }),
      expect.anything(),
    );
    expect(f.status).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.store.reconcilingStart()).toBe(false);
  });

  it.each(['denied', 'offline'] as const)(
    'keeps takeover cleanup closed after %s and a late reservation',
    async (failure) => {
      const f = fixture();
      const outgoing = session(A);
      const late = deferred<Awaited<ReturnType<VoiceConversationControl['start']>>>();
      f.start.mockResolvedValueOnce(takeoverChallenge(outgoing));
      f.start.mockImplementationOnce(async ({ startId }) =>
        ok({ kind: 'reserved', startId, status: { ...connected(outgoing), state: 'ending' } }),
      );
      f.start.mockReturnValueOnce(late.promise);
      if (failure === 'offline') f.start.mockRejectedValue(new Error('Still offline'));
      else
        f.start.mockResolvedValue({
          v: 1,
          ok: false,
          callId: crypto.randomUUID(),
          error: { code: 'ACCESS_DENIED', message: 'Surface no longer authorized', recovery: 'none' },
        });
      await f.store.start(A);
      const confirmation = f.store.confirmTakeover();
      await vi.advanceTimersByTimeAsync(250);
      f.store.cancelStart();
      await confirmation;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(f.store.reconcilingStart()).toBe(failure === 'offline');
      expect(f.start.mock.calls.slice(2).every(([params]) => params === f.start.mock.calls[1][0])).toBe(true);
      if (failure === 'denied') expect(f.start).toHaveBeenCalledTimes(4);
      else expect(f.start.mock.calls.length).toBeGreaterThan(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.store.reconcilingStart()).toBe(false);
      const calls = f.start.mock.calls.length;
      late.resolve(
        ok({
          kind: 'reserved',
          startId: f.start.mock.calls[1][0].startId,
          status: { ...connected(outgoing), state: 'ending' },
        }),
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.start).toHaveBeenCalledTimes(calls);
      expect(f.end).not.toHaveBeenCalled();
      expect(f.status).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
      const next = session(B);
      f.start.mockImplementationOnce(async ({ startId }) => ok({ kind: 'assigned', startId, status: connected(next) }));
      await f.store.start(B);
      expect(f.store.active()?.session).toEqual(next);
    },
  );

  it('stops local audio on owner loss and ignores the former session’s late observations', async () => {
    const f = fixture();
    await f.store.start(A);
    const activeA = f.store.active()!.session;
    f.heartbeat.mockResolvedValueOnce(connected(session(A, 2)));
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.store.active()).toBeUndefined();
    expect(f.store.issue()).toBe('ownerLost');
    expect(f.end).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledTimes(1);
    await f.store.start(B);
    f.audioStates[0]({ phase: 'reconnect-required', issue: 'missing-frames' });
    f.events.get(activeA.sessionId)?.({ type: 'activity', session: activeA, activity: 'assistantOutput' });
    expect(f.store.audioState().phase).toBe('active');
    expect(f.store.active()?.session.voiceChatRef).toEqual(B);
  });

  it('discards stale selected history and a late text receipt after switching conversations', async () => {
    const f = fixture();
    await f.store.start(A);
    const history = deferred<Awaited<ReturnType<VoiceConversationHistory['read']>>>();
    f.read.mockReturnValueOnce(history.promise);
    const opening = f.store.openVoiceChat(A);
    await vi.advanceTimersByTimeAsync(0);
    await f.store.openVoiceChat(remote);
    history.resolve({ history: page(A, 'stale history') });
    await opening;
    expect(f.store.savedView()?.ref).toEqual(remote);
    expect(f.store.active()?.history?.items[0].text).toBe(A.voiceChatId);
    expect(f.create).toHaveBeenCalledTimes(1);

    const receipt = deferred<Awaited<ReturnType<VoiceConversationControl['submit']>>>();
    f.submit.mockReturnValueOnce(receipt.promise);
    const sending = f.store.sendText('  Sent on A only  ');
    await vi.advanceTimersByTimeAsync(0);
    const { inputId, text } = f.submit.mock.calls[0][1];
    await f.store.start(B);
    receipt.resolve(ok({ inputId, messageId: 'message', historySeq: 2, inputStatus: 'applied' }));
    await sending;
    expect(text).toBe('  Sent on A only  ');
    expect(f.store.active()?.session.voiceChatRef).toEqual(B);
    expect(f.store.pendingInput()).toBeUndefined();
    expect(f.submit).toHaveBeenCalledTimes(1);
  });

  it('ends once after 120 seconds of healthy silence and a 30-second countdown', async () => {
    const f = fixture();
    await f.store.start(A);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(f.store.countdownSeconds()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.store.countdownSeconds()).toBe(30);
    expect(f.heartbeat).toHaveBeenCalled();
    await f.store.openVoiceChat(remote);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.store.countdownSeconds()).toBe(1);
    expect(f.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.end).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: 'inactivity' }),
      expect.anything(),
    );
    expect(f.flushCapture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(f.end).toHaveBeenCalledTimes(1);
  });

  it('marks a stalled saved view unavailable and ignores its late page after selecting another chat', async () => {
    const f = fixture();
    const stalled = deferred<Awaited<ReturnType<VoiceConversationHistory['read']>>>();
    f.read.mockReturnValueOnce(stalled.promise);
    const opening = f.store.openVoiceChat(A);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.store.savedView()).toMatchObject({ ref: A, status: 'unavailable' });
    await opening;
    expect(f.read.mock.calls[0][1].aborted).toBe(true);
    await f.store.openVoiceChat(B);
    stalled.resolve({ history: page(A, 'stale') });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.savedView()).toMatchObject({ ref: B, status: 'ready' });
    f.read.mockReturnValueOnce(new Promise(() => undefined));
    const closing = f.store.openVoiceChat(remote);
    await vi.advanceTimersByTimeAsync(0);
    f.store.closeVoiceView();
    await closing;
    expect(f.read.mock.calls[2][1].aborted).toBe(true);
    expect(f.store.savedView()).toBeUndefined();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('prepends each older page until the beginning and drops outstanding pages on re-entry', async () => {
    const f = fixture();
    const history = (id: string, nextCursor?: string): HistoryPage => {
      const latest = page(A, id);
      return { ...latest, items: [{ ...latest.items[0], id }], nextCursor };
    };
    f.read
      .mockResolvedValueOnce({ history: history('3', 'before-3') })
      .mockRejectedValueOnce(new Error('Cursor expired'))
      .mockResolvedValueOnce({ history: history('2', 'before-2') })
      .mockResolvedValueOnce({ history: history('1') });
    await f.store.openVoiceChat(A);
    await f.store.loadOlderVoiceHistory();
    await f.store.loadOlderVoiceHistory();
    await f.store.loadOlderVoiceHistory();
    expect(f.store.savedView()?.history?.items.map(({ id }) => id)).toEqual(['1', '2', '3']);
    expect(f.read).toHaveBeenCalledTimes(4);
    expect(f.read.mock.calls[1][2]?.cursor).toBe('before-3');
    expect(f.read.mock.calls[2][2]).toEqual({ before: '3' });
    expect(f.read.mock.calls[3][2]).toEqual({ before: '3', cursor: 'before-2' });

    const stale = deferred<Awaited<ReturnType<VoiceConversationHistory['read']>>>();
    f.read
      .mockResolvedValueOnce({ history: history('3', 'before-3') })
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ history: history('4') });
    await f.store.openVoiceChat(A);
    const loading = f.store.loadOlderVoiceHistory();
    await vi.advanceTimersByTimeAsync(0);
    await f.store.openVoiceChat(A);
    stale.resolve({ history: history('2', 'before-2') });
    await loading;
    expect(f.read.mock.calls[5][1].aborted).toBe(true);
    expect(f.store.savedView()?.history?.items.map(({ id }) => id)).toEqual(['4']);
  });

  it('uses saved policy and resets the deadline for assistant output, accepted text and Continue', async () => {
    const f = fixture({ inactivitySeconds: 30, countdownSeconds: 5 });
    await f.store.start(A);
    const session = f.store.active()!.session;
    const activity = (activity: 'speech' | 'assistantOutput') =>
      f.events.get(session.sessionId)?.({ type: 'activity', session, activity });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.store.countdownSeconds()).toBe(5);
    activity('assistantOutput');
    expect(f.store.countdownSeconds()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    f.submit.mockRejectedValueOnce(new Error('Lost response'));
    await f.store.sendText('  Keep exact whitespace.  ');
    expect(f.store.pendingInput()?.state).toBe('unknown');
    expect(f.store.countdownSeconds()).toBe(5);
    await f.store.retryText();
    expect(f.submit.mock.calls[0][1]).toEqual(f.submit.mock.calls[1][1]);
    expect(f.submit.mock.calls[1][1].text).toBe('  Keep exact whitespace.  ');
    expect(f.store.countdownSeconds()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(34_999);
    expect(f.store.countdownSeconds()).toBe(1);
    f.store.continueConversation();
    expect(f.store.countdownSeconds()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29_999);
    activity('speech');
    expect(f.store.countdownSeconds()).toBeUndefined();
  });

  it('pauses the healthy countdown during missing frames, while keeping the same conversation', async () => {
    const f = fixture({ inactivitySeconds: 30, countdownSeconds: 5 });
    await f.store.start(A);
    await vi.advanceTimersByTimeAsync(32_000);
    expect(f.store.countdownSeconds()).toBe(3);
    const active = f.store.active();
    f.audioStates[0]({ phase: 'reconnecting' });
    f.audioStates[0]({ phase: 'reconnect-required', issue: 'missing-frames' });
    expect(f.store.countdownSeconds()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.store.active()).toEqual(active);
    expect(f.end).not.toHaveBeenCalled();
    f.audioStates[0]({ phase: 'active' });
    expect(f.store.countdownSeconds()).toBe(3);
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.end).toHaveBeenCalledTimes(1);
  });

  it('retains unknown application after delayed text acceptance and retries the original input', async () => {
    const f = fixture({ inactivitySeconds: 30, countdownSeconds: 5 });
    await f.store.start(A);
    const current = f.store.active()!.session;
    const exact = '  the text must be exact  ';
    await vi.advanceTimersByTimeAsync(30_000);
    f.submit.mockRejectedValueOnce(new Error('Lost response'));
    await f.store.sendText(exact);
    expect(f.store.countdownSeconds()).toBe(5);
    const { inputId } = f.submit.mock.calls[0][1];
    f.events.get(current.sessionId)?.({
      v: 1,
      type: 'textAccepted',
      seq: 1,
      eventId: crypto.randomUUID(),
      session: current,
      payload: { inputId, text: exact, messageId: 'message', historySeq: 2 },
    });
    expect(f.store.pendingInput()?.state).toBe('unknown');
    expect(f.store.countdownSeconds()).toBeUndefined();
    expect(f.store.canSendText()).toBe(false);
    await f.store.retryText();
    expect(f.submit.mock.calls[1][1]).toEqual({ inputId, text: exact });
    expect(f.store.pendingInput()?.state).toBe('stored');
  });

  it('dismisses only the settled input status and keeps a later send isolated from its late reply', async () => {
    const f = fixture();
    await f.store.start(A);
    const current = f.store.active()!.session;
    const delayed = deferred<Awaited<ReturnType<VoiceConversationControl['submit']>>>();
    f.submit.mockReturnValueOnce(delayed.promise);
    const sending = f.store.sendText('The first input');
    await vi.advanceTimersByTimeAsync(0);
    const first = f.submit.mock.calls[0][1];
    f.store.dismissInputStatus(first.inputId);
    expect(f.store.pendingInput()?.state).toBe('sending');
    await vi.advanceTimersByTimeAsync(20_000);
    await sending;
    expect(f.store.pendingInput()?.state).toBe('unknown');
    f.read.mockResolvedValueOnce({ history: page(A, first.text) });
    const accepted = (seq: number): VoiceConversationObservation => ({
      v: 1,
      type: 'textAccepted',
      seq,
      eventId: crypto.randomUUID(),
      session: current,
      payload: { ...first, messageId: 'message', historySeq: 2 },
    });
    f.events.get(current.sessionId)?.(accepted(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.active()?.history?.items[0].text).toBe(first.text);
    f.store.dismissInputStatus(crypto.randomUUID());
    expect(f.store.pendingInput()?.inputId).toBe(first.inputId);
    f.store.dismissInputStatus(first.inputId);
    expect(f.store.pendingInput()).toBeUndefined();
    expect(f.store.canSendText()).toBe(true);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.store.active()?.history?.items[0].text).toBe(first.text);

    const next = deferred<Awaited<ReturnType<VoiceConversationControl['submit']>>>();
    f.submit.mockReturnValueOnce(next.promise);
    const submittingNext = f.store.sendText('A separate second input');
    await vi.advanceTimersByTimeAsync(0);
    const second = f.submit.mock.calls[1][1];
    expect(second.inputId).not.toBe(first.inputId);
    const readsAfterFirst = f.read.mock.calls.length;
    delayed.resolve(ok({ inputId: first.inputId, messageId: 'message', historySeq: 2, inputStatus: 'applied' }));
    f.events.get(current.sessionId)?.(accepted(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.pendingInput()).toMatchObject({ ...second, state: 'sending' });
    expect(f.read).toHaveBeenCalledTimes(readsAfterFirst);
    next.resolve(ok({ inputId: second.inputId, messageId: 'second', historySeq: 3, inputStatus: 'stored' }));
    await submittingNext;
    expect(f.store.pendingInput()).toMatchObject({ ...second, state: 'stored' });
  });

  it('rejects Continue at the exact deadline even if the click runs before the countdown timer', async () => {
    const f = fixture({ inactivitySeconds: 30, countdownSeconds: 5 });
    setTimeout(() => f.store.continueConversation(), 35_000);
    await f.store.start(A);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(f.end).toHaveBeenCalledTimes(1);
    expect(f.flushCapture).toHaveBeenCalledTimes(1);
    expect(f.store.phase()).toBe('idle');
  });

  it('counts the first durable acceptance after dismissal without changing the next input status', async () => {
    const f = fixture({ inactivitySeconds: 30, countdownSeconds: 5 });
    await f.store.start(A);
    const current = f.store.active()!.session;
    f.submit.mockReturnValueOnce(new Promise(() => undefined));
    const firstSend = f.store.sendText('Original exact input');
    await vi.advanceTimersByTimeAsync(20_000);
    await firstSend;
    const first = f.submit.mock.calls[0][1];
    f.store.dismissInputStatus(first.inputId);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.store.countdownSeconds()).toBe(5);
    f.submit.mockReturnValueOnce(new Promise(() => undefined));
    void f.store.sendText('The next input');
    await vi.advanceTimersByTimeAsync(0);
    const second = f.submit.mock.calls[1][1];
    f.read.mockResolvedValueOnce({ history: page(A, first.text) });
    const accepted = (seq: number): VoiceConversationObservation => ({
      v: 1,
      type: 'textAccepted',
      seq,
      eventId: crypto.randomUUID(),
      session: current,
      payload: { ...first, messageId: 'first', historySeq: 2 },
    });
    f.events.get(current.sessionId)?.(accepted(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.countdownSeconds()).toBeUndefined();
    expect(f.store.active()?.history?.items[0].text).toBe(first.text);
    expect(f.store.pendingInput()).toMatchObject({ ...second, state: 'sending' });
    expect(f.read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(29_999);
    f.events.get(current.sessionId)?.(accepted(2));
    await vi.advanceTimersByTimeAsync(1);
    expect(f.store.countdownSeconds()).toBe(5);
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.submit).toHaveBeenCalledTimes(2);
  });

  it('isolates surface injectors and ignores duplicate release of an earlier claim', () => {
    const parent = TestBed.inject(EnvironmentInjector);
    const desktop = createEnvironmentInjector([VoiceSurfaceCapture], parent);
    const phone = createEnvironmentInjector([VoiceSurfaceCapture], parent);
    try {
      const voice = desktop.get(VoiceSurfaceCapture);
      const dictation = phone.get(VoiceSurfaceCapture);
      const old = voice.reserveLive()!;
      const oldScope = old.prepareAudio()!;
      const onPhone = dictation.acquire('dictation')!;
      expect(voice.acquire('dictation')).toBeUndefined();
      expect(dictation.reserveLive()).toBeUndefined();
      expect(onPhone).toBeDefined();
      old.release();
      const current = voice.acquire('dictation')!;
      old.release();
      expect(oldScope.acquire('liveVoice')).toBeUndefined();
      expect(voice.reserveLive()).toBeUndefined();
      current.release();
      onPhone.release();
    } finally {
      desktop.destroy();
      phone.destroy();
    }
  });
});
