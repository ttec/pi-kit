import { provideCopilotKit } from '@copilotkit/angular';
import { Component, inject, input, output, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  VoiceConversationAudio,
  VoiceConversationControl,
  VoiceConversationHistory,
  VoiceConversationStore,
  VoiceSurfaceCapture,
} from '@pi-kit/chat/data';
import { TranslocoService } from '@pi-kit/i18n';
import type { HistoryPage, SessionRef, VoiceChatRef } from '@pi-kit/protocol';
import type { VoiceSettingsSource } from '@pi-kit/settings/api';
import { CurrentVoiceThread } from './current-voice-thread';
import { VoiceProfile } from './voice-profile';
import { VoiceSessionButtons } from './voice-session-buttons';
import { VoiceSessionControls } from './voice-session-controls';
import { VoiceWorkActivityPanel } from './voice-work-activity';
import type { VoiceOneOffSelection } from './voice-view-ports';
import { VoiceConversationView } from './voice-conversation-view';
import {
  VoiceConversationPresentation,
  VoiceWorkRouting,
  type VoiceWorkActivity,
  type VoiceWorkCandidate,
  type VoiceSettingsOpener,
} from './voice-view-ports';

const A = { instanceId: '10000000-0000-4000-8000-000000000001', voiceChatId: '20000000-0000-4000-8000-000000000001' };
const B = { ...A, voiceChatId: '20000000-0000-4000-8000-000000000002' };
const session = (voiceChatRef: VoiceChatRef): SessionRef => ({
  voiceChatRef,
  sessionId: '30000000-0000-4000-8000-000000000001',
  generation: 1,
});
const connected = (session: SessionRef) => ({ session, state: 'connected' as const, statusRevision: 2 });
const ok = <T>(result: T) => ({ v: 1 as const, ok: true as const, callId: crypto.randomUUID(), result });

function page(ref: VoiceChatRef, text: string): HistoryPage {
  return {
    chatRef: { ...ref, type: 'voice' },
    snapshotId: 'confirmed-history',
    items: [{ id: 'message', sourceEntryId: 'message', role: 'assistant', type: 'message', text }],
  };
}

function conflict(expiresIn: number): Awaited<ReturnType<VoiceConversationControl['start']>> {
  return {
    v: 1,
    callId: crypto.randomUUID(),
    ok: false,
    error: {
      code: 'SESSION_CONFLICT',
      message: 'Active elsewhere',
      recovery: 'refreshSession',
      context: {
        kind: 'sessionConflict',
        current: connected(session(A)),
        takeover: { token: 'fixture-takeover', expiresAt: new Date(Date.now() + expiresIn).toISOString() },
      },
    },
  };
}

const date = '2026-11-09T16:00:00.000Z';
const work = (ordinal: number, title: string): VoiceWorkCandidate => ({
  chatRef: { type: 'work', instanceId: A.instanceId, threadId: `40000000-0000-4000-8000-00000000000${ordinal}` },
  projectRef: { instanceId: A.instanceId, cwd: 'C:/fixtures/orchard' },
  instanceName: 'fixture',
  projectName: 'Fixture project',
  title,
  status: { type: 'work', activity: 'idle', runActive: false, queuedCount: 0, lastRun: 'finished' },
});
const firstWork = work(1, 'Primary work');
const secondWork = work(2, 'One-off work');
const workSelection = (chat: VoiceWorkCandidate) => chat.chatRef.instanceId + '/' + chat.chatRef.threadId;
const receipt = (ordinal: number) => ({
  requestId: `60000000-0000-4000-8000-00000000000${ordinal}`,
  threadRef: { instanceId: A.instanceId, threadId: firstWork.chatRef.threadId },
  deliveryRevision: 1,
});
const receipts: VoiceWorkActivity['receipts'] = [
  {
    delivery: {
      ...receipt(1),
      receipt: 'confirmed',
      receiptAt: date,
      status: 'queued',
      queueAcceptedAt: date,
      retry: 'notNeeded',
    },
  },
  {
    delivery: {
      ...receipt(2),
      receipt: 'confirmed',
      receiptAt: date,
      status: 'queued',
      queueAcceptedAt: date,
      retry: 'notNeeded',
    },
    sdkEvidence: 'accepted',
  },
  {
    delivery: {
      ...receipt(3),
      receipt: 'confirmed',
      receiptAt: date,
      status: 'unknown',
      reason: 'ATTEMPT_UNRESOLVED',
      retry: 'blockedUnknown',
    },
    sdkEvidence: 'handled',
  },
  {
    delivery: {
      ...receipt(4),
      receipt: 'confirmed',
      receiptAt: date,
      status: 'visible',
      messageId: 'visible',
      visibleAt: date,
      retry: 'notNeeded',
    },
  },
  {
    delivery: {
      ...receipt(5),
      receipt: 'notConfirmed',
      status: 'unknown',
      reason: 'REPLY_LOST',
      retry: 'blockedUnknown',
    },
  },
  {
    delivery: {
      ...receipt(6),
      receipt: 'confirmed',
      receiptAt: date,
      status: 'visible',
      messageId: 'completed',
      visibleAt: date,
      retry: 'notNeeded',
    },
    workOutcome: 'finished',
  },
];

@Component({
  imports: [CurrentVoiceThread, VoiceSessionControls],
  template: `
    <h1 #workHeading tabindex="-1" data-testid="work-heading" [hidden]="replaced()">Fixture work view</h1>
    <h1 #replacement tabindex="-1" data-testid="replacement-heading" [hidden]="!replaced()">Replacement work view</h1>
    <pk-current-voice-thread (opened)="opened.emit($event)" />
    <pk-voice-session-controls
      [showActivePrompts]="store.phase() === 'connected'"
      [focusScope]="replaced() ? replacement : workHeading"
      (endRequested)="end()"
      (restoreFocus)="(replaced() ? replacement : workHeading).focus()"
    />
    <button type="button" data-testid="work-action">Keep reading work</button>
  `,
})
class WorkFocusFixture {
  readonly opened = output<VoiceChatRef>();
  readonly replaced = signal(false);
  protected readonly store = inject(VoiceConversationStore);
  protected end(): void {
    void this.store.end();
  }
}

@Component({
  imports: [CurrentVoiceThread, VoiceConversationView, VoiceProfile, VoiceSessionButtons, VoiceWorkActivityPanel],
  template: `
    @if (store.savedView(); as saved) {
      <pk-voice-session-buttons data-testid="voice-header-controls" [ref]="saved.ref" />
      @for (ref of [saved.ref]; track ref.voiceChatId) {
        @if (openSettings() && presentation.details(ref); as details) {
          <pk-voice-profile [ref]="ref" [details]="details" [opener]="openSettings()" />
        }
        @if (showWork()) {
          <pk-voice-work-activity [ref]="ref" (oneOffChanged)="oneOffChanged.emit($event)" />
        }
      }
    }
    <pk-voice-conversation-view />
    <pk-current-voice-thread />
  `,
})
class VoiceShellFixture {
  readonly openSettings = input<VoiceSettingsOpener>();
  readonly showWork = input(false);
  readonly oneOffChanged = output<VoiceOneOffSelection>();
  protected readonly store = inject(VoiceConversationStore);
  protected readonly presentation = inject(VoiceConversationPresentation);
}

function countdownShortcut(target: Element, options: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'V',
    altKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
    ...options,
  });
  target.dispatchEvent(event);
  return event;
}

function mount() {
  const start = vi.fn<VoiceConversationControl['start']>(async (params) =>
    ok({ kind: 'assigned', startId: params.startId, status: connected(session(params.voiceChatRef)) }),
  );
  const end = vi.fn<VoiceConversationControl['end']>(async (session, params) =>
    ok({ endId: params.endId, status: { ...connected(session), state: 'ended', statusRevision: 3 } }),
  );
  const submit = vi.fn<VoiceConversationControl['submit']>(async (_session, params) =>
    ok({ inputId: params.inputId, inputStatus: 'stored', messageId: 'stored', historySeq: 2 }),
  );
  const read = vi.fn<VoiceConversationHistory['read']>(async (ref) => ({
    history: page(ref, ref.voiceChatId === A.voiceChatId ? 'History in A' : 'History in B'),
    policy: { inactivitySeconds: 30, countdownSeconds: 5 },
  }));
  const reconnect = vi.fn(async () => publishAudio?.({ phase: 'active' }));
  const playCue = vi.fn();
  const endCue = vi.fn();
  const startAudio = vi.fn(async () => publishAudio?.({ phase: 'active' }));
  let publishAudio: Parameters<VoiceConversationAudio['create']>[1] | undefined;
  const create = vi.fn<VoiceConversationAudio['create']>((capture, publish) => {
    publishAudio = publish;
    const loan = capture.acquire('liveVoice');
    return {
      start: startAudio,
      close: () => loan?.release(),
      flushCapture: async () => true,
      reconnect,
      setMicMuted: () => undefined,
      setPlaybackMuted: () => undefined,
      playCue,
      takeEndCue: () => endCue,
    };
  });
  const routing = signal<VoiceWorkActivity>({
    access: 'ready',
    canDelegate: true,
    target: { status: 'ready', chat: firstWork },
    candidates: [firstWork, secondWork],
    assignments: [
      { chat: firstWork, isCurrent: true, use: 'selected', lastSuccessfulAction: { kind: 'select', at: date } },
    ],
    receipts,
  });
  const setTarget = vi.fn<VoiceWorkRouting['setPersistentTarget']>(async (_ref, target) => {
    const chat = routing().candidates.find((candidate) => candidate.chatRef === target);
    if (!chat) return 'unavailable';
    routing.update((state) => ({
      ...state,
      target: { status: 'ready', chat },
      assignments: state.assignments.map((assignment) => ({
        ...assignment,
        isCurrent: assignment.chat.chatRef === target,
      })),
    }));
    return 'confirmed';
  });
  const refreshWork = vi.fn(async (_ref: VoiceChatRef) => true);
  TestBed.configureTestingModule({
    imports: [VoiceConversationView],
    providers: [
      provideCopilotKit({}),
      {
        provide: VoiceWorkRouting,
        useValue: { activity: routing, setPersistentTarget: setTarget, refresh: refreshWork, openWork: vi.fn() },
      },
      {
        provide: VoiceConversationPresentation,
        useValue: {
          details: (ref: VoiceChatRef) => ({
            title: ref.voiceChatId === A.voiceChatId ? 'Conversation A' : 'Conversation B',
            profile: 'Fixture profile',
            hasPriorSession: ref.voiceChatId === B.voiceChatId,
            fixedFields: [
              { label: 'Voice model', value: 'gpt-live-1' },
              { label: 'Reasoning model', value: 'gpt-6-luna' },
              { label: 'Reasoning effort', value: 'Off' },
            ],
            nextSessionPolicy: { inactivitySeconds: 30, countdownSeconds: 5 },
          }),
        },
      },
      {
        provide: VoiceConversationControl,
        useValue: {
          start,
          end,
          submit,
          heartbeat: async (value: SessionRef) => connected(value),
          observe: () => () => undefined,
        },
      },
      { provide: VoiceConversationHistory, useValue: { read } },
      { provide: VoiceConversationAudio, useValue: { create } },
    ],
  });
  const fixture = TestBed.createComponent(VoiceShellFixture);
  const store = TestBed.inject(VoiceConversationStore);
  // Observe the real actions so a DOM assertion can wait for the exact operation it triggered.
  const actions = [
    vi.spyOn(store, 'openVoiceChat'),
    vi.spyOn(store, 'start'),
    vi.spyOn(store, 'resume'),
    vi.spyOn(store, 'end'),
    vi.spyOn(store, 'reconnectAudio'),
    vi.spyOn(store, 'sendText'),
    vi.spyOn(store, 'retryText'),
    vi.spyOn(store, 'loadOlderVoiceHistory'),
  ];
  const root = fixture.nativeElement as HTMLElement;
  function get<T extends Element = HTMLElement>(id: string): T {
    const element = root.querySelector<T>(`[data-testid="${id}"]`);
    if (!element) throw new Error(`No visible control named ${id}.`);
    return element;
  }
  async function render(): Promise<void> {
    await Promise.all(
      actions.map((action) => {
        const result = action.mock.results.at(-1);
        return result?.type === 'return' ? result.value : undefined;
      }),
    );
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }
  async function tick(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
  }
  async function click(id: string): Promise<void> {
    get<HTMLButtonElement>(id).click();
    await render();
  }
  async function open(ref: VoiceChatRef = A): Promise<void> {
    await store.openVoiceChat(ref);
    await render();
  }
  function type(text: string): HTMLTextAreaElement {
    const field = get<HTMLTextAreaElement>('voice-text');
    field.value = text;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    return field;
  }
  return {
    fixture,
    root,
    store,
    get,
    render,
    click,
    open,
    type,
    start,
    end,
    submit,
    read,
    create,
    reconnect,
    playCue,
    endCue,
    startAudio,
    tick,
    setTarget,
    refreshWork,
    routing,
    capture: TestBed.inject(VoiceSurfaceCapture),
    lang: TestBed.inject(TranslocoService),
    audio: (state: Parameters<NonNullable<typeof publishAudio>>[0]) => publishAudio?.(state),
  };
}

describe('voice conversation view', () => {
  afterEach(() => vi.useRealTimers());
  it('shares capture readiness across the Play overlay, header and global indicator', async () => {
    const f = mount();
    f.startAudio.mockImplementationOnce(async () => f.audio({ phase: 'active', captureReady: false }));
    await f.open();
    const header = f.get('voice-header-controls');
    const headerStatus = () => header.querySelector('[data-testid="voice-session-status"]');
    const globalStatus = () => f.get('current-voice-thread').querySelector('[data-testid="voice-session-status"]');
    const expectStatus = (state: string) => {
      expect(headerStatus()?.getAttribute('data-state')).toBe(state);
      expect(globalStatus()?.getAttribute('data-state')).toBe(state);
      expect(headerStatus()?.getAttribute('role')).toBe('status');
      expect(globalStatus()?.getAttribute('role')).toBeNull();
    };

    expect(headerStatus()?.getAttribute('data-state')).toBe('stopped');
    expect(f.get<HTMLTextAreaElement>('voice-text').disabled).toBe(true);
    const play = f.get<HTMLButtonElement>('voice-composer-play');
    expect(play.textContent).toContain('Start voice session');
    expect(f.start).not.toHaveBeenCalled();
    play.click();
    f.fixture.detectChanges();
    expectStatus('connecting');
    expect(f.get('voice-composer-overlay').textContent).toContain('Connecting');
    expect(f.root.querySelector('[data-testid="voice-composer-play"]')).toBeNull();
    play.click();
    await f.render();
    expect(f.start).toHaveBeenCalledOnce();
    expectStatus('connecting');
    expect(f.playCue).not.toHaveBeenCalled();

    f.audio({ phase: 'active', captureReady: true });
    f.audio({ phase: 'active', captureReady: true });
    await f.render();
    expectStatus('ready');
    expect(f.get('voice-capture-status').textContent).toContain('Ready to speak');
    expect(f.get<HTMLTextAreaElement>('voice-text').disabled).toBe(false);
    expect(f.playCue).toHaveBeenCalledExactlyOnceWith('ready');

    header.querySelector<HTMLButtonElement>('[aria-label="Mute microphone"]')!.click();
    await f.render();
    expectStatus('muted');
    expect(f.playCue).toHaveBeenLastCalledWith('mute');
    f.audio({ phase: 'active', captureReady: false });
    header.querySelector<HTMLButtonElement>('[aria-label="Unmute microphone"]')!.click();
    await f.render();
    expectStatus('connecting');
    expect(f.playCue).toHaveBeenLastCalledWith('unmute');
    f.audio({ phase: 'active', captureReady: true });
    await f.render();
    expectStatus('ready');
    expect(f.playCue.mock.calls).toEqual([['ready'], ['mute'], ['unmute']]);

    await f.click('voice-session-toggle');
    expectStatus('stopped');
    expect(f.endCue).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.get('voice-composer-play').textContent).toContain('Resume voice session');
  });

  it('skips sounds on recovery, muted playback, duplicate toggles and failed stop', async () => {
    const f = mount();
    await f.open();
    await f.click('voice-composer-play');
    f.audio({ phase: 'reconnect-required', issue: 'connection-lost' });
    f.audio({ phase: 'active', captureReady: true });
    f.store.setPlaybackMuted(true);
    f.store.setMicMuted(true);
    f.store.setMicMuted(false);
    expect(f.playCue).not.toHaveBeenCalled();
    f.store.setPlaybackMuted(false);
    f.store.setMicMuted(true);
    f.store.setMicMuted(true);
    expect(f.playCue).toHaveBeenCalledExactlyOnceWith('mute');

    f.end.mockRejectedValueOnce(new Error('Fixture end failed'));
    await f.click('voice-session-toggle');
    expect(f.endCue).toHaveBeenCalledExactlyOnceWith(false);
  });
  it('opens at the latest message and anchors the viewport when scrolling up loads history', async () => {
    const f = mount();
    const recent = { ...page(A, 'Recent message'), nextCursor: 'older' };
    const older = page(A, 'Older message');
    older.items[0] = { ...older.items[0], id: 'older' };
    f.read
      .mockResolvedValueOnce({ history: recent })
      .mockResolvedValueOnce({ history: older })
      .mockResolvedValueOnce({ history: recent });
    const opening = f.store.openVoiceChat(A);
    f.fixture.detectChanges();
    const scroller = f.get('voice-transcript').closest<HTMLElement>('[cdkscrollable]')!;
    let scrollTop = 0;
    Object.defineProperties(scroller, {
      clientHeight: { get: () => 200 },
      scrollHeight: { get: () => 500 + Math.max(0, scroller.querySelectorAll('ol > li').length - 1) * 200 },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, scroller.scrollHeight - scroller.clientHeight);
        },
      },
    });
    await opening;
    await f.render();
    expect(scroller.scrollTop).toBe(300);
    const recentRow = scroller.querySelector('ol > li')!;
    vi.spyOn(recentRow, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, [...recentRow.parentElement!.children].indexOf(recentRow) * 200 - scroller.scrollTop),
    );
    scroller.scrollTop = 50;
    scroller.dispatchEvent(new Event('scroll'));
    await f.render();
    expect(scroller.querySelector('ol')?.textContent).toMatch(/Older message.*Recent message/s);
    expect(scroller.scrollTop).toBe(250);
    expect(f.read).toHaveBeenCalledTimes(2);
    await f.open(A);
    expect(scroller.scrollTop).toBe(300);
    expect(scroller.querySelector('ol')?.textContent).toContain('Recent message');
    expect(scroller.querySelector('ol')?.textContent).not.toContain('Older message');
  });

  it('reads the exact saved transcript without taking audio and leaves A live while B is viewed', async () => {
    const f = mount();
    await f.open();
    expect(f.root.textContent).toContain('History in A');
    expect(f.get<HTMLTextAreaElement>('voice-text').disabled).toBe(true);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
    await f.click('voice-session-toggle');
    expect(f.start).toHaveBeenCalledWith(expect.objectContaining({ voiceChatRef: A }), expect.anything());
    expect(f.create).toHaveBeenCalledOnce();
    await f.open(B);
    expect(f.root.textContent).toContain('History in B');
    expect(f.root.textContent).not.toContain('History in A');
    expect(f.store.active()?.session.voiceChatRef).toEqual(A);
    expect(f.get<HTMLTextAreaElement>('voice-text').disabled).toBe(true);
    expect(f.end).not.toHaveBeenCalled();
    await f.click('voice-session-toggle');
    expect(f.end).toHaveBeenCalledWith(
      session(A),
      expect.objectContaining({ reason: 'chatSwitch' }),
      expect.anything(),
    );
    expect(f.start.mock.calls.at(-1)?.[0].voiceChatRef).toEqual(B);
    expect(f.end.mock.invocationCallOrder[0]).toBeLessThan(f.start.mock.invocationCallOrder[1]);
  });

  it('keeps the sidebar and top-bar mute controls in sync', async () => {
    const f = mount();
    await f.open();
    await f.click('voice-session-toggle');
    const header = f.get('voice-header-controls');
    const footer = f.get('current-voice-thread');
    header.querySelector<HTMLButtonElement>('[aria-label="Mute microphone"]')?.click();
    await f.render();
    expect(footer.querySelector('[aria-label="Unmute microphone"]')?.getAttribute('aria-pressed')).toBe('true');
    footer.querySelector<HTMLButtonElement>('[aria-label="Mute voice playback"]')?.click();
    await f.render();
    expect(header.querySelector('[aria-label="Unmute voice playback"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(header.querySelector('[aria-label="Unmute microphone"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(f.end).not.toHaveBeenCalled();
  });

  it('preserves exact typed text and requires an explicit choice after an uncertain result', async () => {
    const f = mount();
    await f.open();
    await f.click('voice-session-toggle');
    const metadata = f.get('voice-model-metadata');
    expect(metadata.querySelectorAll('dt')).toHaveLength(3);
    expect(metadata.textContent).toContain('gpt-live-1');
    expect(metadata.textContent).toContain('gpt-6-luna');
    expect(metadata.textContent).toContain('Off');
    expect(metadata.querySelector('input, select, button')).toBeNull();
    const exact = '  first line\nsecond line  ';
    f.submit.mockRejectedValueOnce(new Error('Uncertain fixture')).mockRejectedValueOnce(new Error('Uncertain again'));
    const field = f.type(exact);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    expect(f.submit).not.toHaveBeenCalled();
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await f.render();
    expect(f.submit).toHaveBeenCalledOnce();
    const original = f.submit.mock.calls[0][1];
    expect(original.text).toBe(exact);
    expect(f.get('voice-input-status').textContent).toContain('could not confirm');
    expect(f.get<HTMLTextAreaElement>('voice-text').disabled).toBe(true);
    await f.click('voice-retry-input');
    expect(f.submit.mock.calls[1][1]).toEqual(original);
    expect(f.get('voice-input-status').textContent).toContain('could not confirm');
    await f.click('voice-dismiss-input');
    expect(f.submit).toHaveBeenCalledTimes(2);
    expect(f.root.querySelector('[data-testid="voice-input-status"]')).toBeNull();
    f.type('Another message');
    await f.click('voice-send');
    expect(f.submit.mock.calls[2][1].inputId).not.toBe(original.inputId);
    expect(f.submit.mock.calls[2][1].text).toBe('Another message');
    expect(f.get('voice-input-status').textContent).toContain('saved');
  });

  it('explains a local mode conflict and offers manual reconnect after automatic attempts fail', async () => {
    const f = mount();
    await f.open();
    const dictation = f.capture.acquire('dictation');
    await f.click('voice-session-toggle');
    expect(f.start).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.root.textContent).toContain('dictation');
    expect(f.capture.acquire('dictation')).toBeUndefined();
    dictation?.release();
    await f.click('voice-session-toggle');
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const fault = { phase: 'reconnect-required' } as const;
    for (let attempt = 0; attempt < 3; attempt++) {
      f.reconnect.mockImplementationOnce(async () => f.audio(fault));
    }
    f.audio(fault);
    await f.tick(3499);
    expect(f.get('current-voice-thread').textContent).toContain('Reconnecting audio');
    expect(f.root.querySelector('[data-testid="voice-reconnect"]')).toBeNull();
    await f.tick(1);
    expect(f.get('current-voice-thread').textContent).toContain('Audio disconnected');
    expect(f.root.querySelector('[data-testid="voice-inactivity"]')).toBeNull();
    expect(f.reconnect).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
    await f.click('voice-reconnect');
    expect(f.reconnect).toHaveBeenCalledTimes(4);
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.end).not.toHaveBeenCalled();
  });

  it('traps the takeover dialog, declines by Escape and restores focus without taking audio', async () => {
    const f = mount();
    await f.open();
    f.start.mockResolvedValueOnce(conflict(30_000));
    f.get('voice-session-toggle').focus();
    await f.click('voice-session-toggle');
    const dialog = f.root.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(dialog?.getAttribute('aria-labelledby')).toBe('voice-takeover-heading');
    expect(dialog?.contains(document.activeElement)).toBe(true);
    expect(f.get('voice-decline').textContent).toContain('Keep other session');
    expect(f.get('voice-confirm').textContent).toContain('Take over');
    dialog?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await f.render();
    expect(f.root.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(f.get('voice-session-toggle'));
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.end).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('expires an unconfirmed takeover and keeps the microphone idle', async () => {
    const f = mount();
    await f.open();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    f.start.mockResolvedValueOnce(conflict(1_000));
    f.get('voice-session-toggle').click();
    await f.tick(0);
    expect(f.get('voice-confirm')).toBeTruthy();
    await f.tick(1_000);
    expect(f.root.querySelector('[role="dialog"]')).toBeNull();
    expect(f.root.textContent).toContain('takeover offer expired');
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('shows a takeover reservation reconciliation and makes no second start or audio loan', async () => {
    const f = mount();
    await f.open();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    f.start.mockResolvedValueOnce(conflict(30_000));
    f.start.mockImplementationOnce(async ({ startId }) =>
      ok({ kind: 'reserved', startId, status: { ...connected(session(A)), state: 'ending' } }),
    );
    let finish!: (result: Awaited<ReturnType<VoiceConversationControl['start']>>) => void;
    f.start.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    f.get('voice-session-toggle').click();
    await f.tick(0);
    f.get('voice-confirm').click();
    await f.tick(0);
    expect(f.start).toHaveBeenCalledTimes(2);
    f.get('voice-cancel-start').click();
    await f.tick(0);
    expect(f.root.textContent).toContain('Checking whether the conversation started');
    expect(f.get('voice-session-toggle').getAttribute('aria-disabled')).toBe('true');
    expect(f.start.mock.calls[2][0]).toEqual(f.start.mock.calls[1][0]);
    const replacement = { ...session(A), generation: 2 };
    finish(ok({ kind: 'assigned', startId: f.start.mock.calls[2][0].startId, status: connected(replacement) }));
    await f.tick(0);
    expect(f.root.textContent).not.toContain('Checking whether the conversation started');
    expect(f.create).not.toHaveBeenCalled();
    expect(f.end).toHaveBeenCalledExactlyOnceWith(
      replacement,
      expect.objectContaining({ reason: 'failure' }),
      expect.anything(),
    );
  });

  it('announces healthy inactivity once, continues by intent and ends from the later prompt', async () => {
    const f = mount();
    f.fixture.componentRef.setInput('showWork', true);
    await f.open();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    f.get('voice-session-toggle').click();
    await f.tick(0);
    expect(f.create).toHaveBeenCalledOnce();
    const reading = f.get('voice-refresh-work');
    reading.focus();
    await f.tick(30_000);
    expect(document.activeElement).toBe(reading);
    const prompt = f.get('voice-inactivity');
    const continueButton = f.get('voice-continue');
    const live = prompt.parentElement?.querySelector('[role="status"]');
    const announcement = live?.textContent;
    expect(announcement).toContain('keep the conversation open');
    expect(continueButton.getAttribute('aria-label')).toBe('Keep conversation open');
    expect(continueButton.textContent).toContain('5');
    await f.tick(1_000);
    expect(continueButton.textContent).toContain('4');
    expect(live?.textContent).toBe(announcement);
    expect(continueButton.getAttribute('aria-keyshortcuts')).toBe('Alt+Shift+V');
    countdownShortcut(reading, { isComposing: true });
    expect(document.activeElement).toBe(reading);
    reading.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
    countdownShortcut(reading);
    expect(document.activeElement).toBe(reading);
    const modal = document.createElement('section');
    modal.setAttribute('aria-modal', 'true');
    f.root.append(modal);
    countdownShortcut(reading);
    expect(document.activeElement).toBe(reading);
    modal.remove();
    expect(countdownShortcut(reading).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(continueButton);
    continueButton.click();
    await f.tick(0);
    expect(f.root.querySelector('[data-testid="voice-inactivity"]')).toBeNull();
    expect(document.activeElement).toBe(reading);
    expect(f.end).not.toHaveBeenCalled();
    await f.tick(30_000);
    f.get('voice-inactivity-end').click();
    await f.tick(0);
    expect(f.end).toHaveBeenCalledExactlyOnceWith(
      session(A),
      expect.objectContaining({ reason: 'hangup' }),
      expect.anything(),
    );
    expect(f.get<HTMLTextAreaElement>('voice-text').disabled).toBe(true);
  });

  it('changes a one-off selection separately and only shows request-correlated work completion', async () => {
    const f = mount();
    const chosen = vi.fn();
    f.fixture.componentRef.setInput('showWork', true);
    f.fixture.componentInstance.oneOffChanged.subscribe(chosen);
    await f.open();
    const choose = (id: string, chat: VoiceWorkCandidate) => {
      const select = f.get<HTMLSelectElement>(id);
      select.value = workSelection(chat);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    choose('voice-one-off-select', secondWork);
    await f.render();
    expect(chosen).toHaveBeenCalledExactlyOnceWith({ voice: A, destination: secondWork.chatRef });
    expect(f.get('voice-current-target').textContent).toContain(firstWork.title);
    expect(f.setTarget).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    const rows = f.root.querySelectorAll<HTMLButtonElement>('[data-testid="voice-work-row"]');
    expect(rows[1].textContent).toContain(secondWork.title);
    rows[1].click();
    expect(TestBed.inject(VoiceWorkRouting).openWork).toHaveBeenCalledExactlyOnceWith(secondWork.chatRef);
    expect(f.get('voice-current-target').textContent).toContain(firstWork.title);
    expect(f.setTarget).not.toHaveBeenCalled();
    const targets = f.root.querySelectorAll<HTMLButtonElement>('[data-testid="voice-set-target"]');
    targets[1].click();
    await f.render();
    const current = f.root.querySelector('[aria-label="One-off work is the current work target"]');
    expect(current?.getAttribute('aria-pressed')).toBe('true');
    expect(f.setTarget).toHaveBeenCalledExactlyOnceWith(A, secondWork.chatRef);
    expect(f.get('voice-current-target').textContent).toContain(secondWork.title);
    expect(f.get<HTMLSelectElement>('voice-one-off-select').value).toBe(workSelection(secondWork));
    const proofs = [...f.root.querySelectorAll('[data-testid="voice-work-receipt"]')].map((row) => row.textContent);
    expect(proofs[0]).toContain('Queued');
    expect(proofs[1]).toContain('Accepted by the work thread');
    expect(proofs[2]).toContain('Taken up by the work thread');
    expect(proofs[3]).toContain('Appended to the work transcript');
    expect(proofs[4]).toContain('Delivery outcome unknown');
    expect(proofs.slice(0, 5).every((text) => !text?.includes('Work completed'))).toBe(true);
    expect(proofs[5]).toContain('Work completed');
    await f.open(B);
    expect(f.get<HTMLSelectElement>('voice-one-off-select').value).toBe('');
    expect(chosen).toHaveBeenCalledOnce();
  });

  it('keeps a pending target write locked across panel closure and reconciles an uncertain result', async () => {
    const f = mount();
    await f.open();
    f.fixture.componentRef.setInput('showWork', true);
    await f.render();
    let resolveWrite!: (result: 'unknown') => void;
    f.setTarget.mockImplementationOnce(() => new Promise((resolve) => (resolveWrite = resolve)));
    const target = () => f.root.querySelectorAll<HTMLButtonElement>('[data-testid="voice-set-target"]')[1];
    const draft = f.root.querySelector<HTMLTextAreaElement>('#voice-work-draft')!;
    draft.value = 'Keep this draft';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    target().click();
    f.fixture.componentRef.setInput('showWork', false);
    await f.render();
    f.fixture.componentRef.setInput('showWork', true);
    await f.render();
    expect(target().getAttribute('aria-disabled')).toBe('true');
    expect(f.root.querySelector<HTMLTextAreaElement>('#voice-work-draft')?.value).toBe('Keep this draft');
    target().click();
    expect(f.setTarget).toHaveBeenCalledTimes(1);
    resolveWrite('unknown');
    await f.render();
    expect(f.refreshWork).toHaveBeenCalledExactlyOnceWith(A);
    expect(target().getAttribute('aria-disabled')).toBe('true');
    await f.click('voice-refresh-work');
    expect(f.refreshWork).toHaveBeenCalledTimes(2);
    expect(target().getAttribute('aria-disabled')).toBe('true');
    target().click();
    expect(f.setTarget).toHaveBeenCalledTimes(1);

    f.refreshWork.mockImplementationOnce(async () => {
      f.routing.update((state) => ({ ...state, target: { status: 'ready', chat: secondWork } }));
      return true;
    });
    await f.click('voice-refresh-work');
    expect(f.refreshWork).toHaveBeenCalledTimes(3);
    expect(f.get('voice-current-target').textContent).toContain(secondWork.title);
    expect(f.root.querySelector('[aria-label="Set Primary work as work target"]')?.getAttribute('aria-disabled')).toBe(
      'false',
    );
    expect(f.setTarget).toHaveBeenCalledTimes(1);
  });

  it('shows an empty and unavailable saved view in German and only reads on explicit reload', async () => {
    const f = mount();
    f.lang.setActiveLang('de');
    f.read.mockResolvedValueOnce({ history: { ...page(B, ''), items: [] } });
    await f.open(B);
    expect(f.root.textContent).toContain('noch keine gespeicherten Nachrichten');
    expect(f.get('voice-session-toggle').getAttribute('aria-label')).toBe('Sprachsitzung fortsetzen');
    expect(f.get<HTMLTextAreaElement>('voice-text').labels?.[0]?.textContent?.trim()).toBe(
      'Nachricht an den Sprachassistenten',
    );
    f.read.mockRejectedValueOnce(new Error('Fixture unavailable'));
    await f.open(A);
    expect(f.root.textContent).toContain('Gesprächsverlauf ist nicht verfügbar');
    expect(f.start).not.toHaveBeenCalled();
    expect(f.read).toHaveBeenCalledTimes(2);
    await f.click('voice-reload-history');
    expect(f.read).toHaveBeenCalledTimes(3);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.root.textContent).toContain('History in A');
  });

  it('closes a stale settings source when the saved view changes', async () => {
    const f = mount();
    let resolve!: (value: VoiceSettingsSource) => void;
    const openSettings = vi.fn<VoiceSettingsOpener>(() => new Promise((complete) => (resolve = complete)));
    const close = vi.fn(async () => undefined);
    const settings: VoiceSettingsSource = {
      resourceId: 'fixture',
      init: {
        scope: 'voiceChat',
        mode: 'edit',
        pluginId: 'fixture',
        uiLanguage: 'en',
        configSchemaVersion: 1,
        immutablePaths: [],
        secretStatus: {},
        capabilities: [],
        expectedRevision: 1,
        values: { profileId: 'preset', fixedConfig: {}, mutableConfig: {} },
      },
      save: vi.fn(),
      options: vi.fn(),
      close,
    };
    f.fixture.componentRef.setInput('openSettings', openSettings);
    await f.open();
    f.get('voice-edit-settings').click();
    expect(openSettings).toHaveBeenCalledExactlyOnceWith(A);
    await f.open(B);
    resolve(settings);
    await f.render();
    expect(close).toHaveBeenCalledOnce();
    expect(f.root.querySelector('[role="dialog"]')).toBeNull();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('returns to or ends the exact live session from the work affordance', async () => {
    const f = mount();
    await f.open();
    await f.click('voice-session-toggle');
    await f.open(B);
    f.store.closeVoiceView();
    const work = TestBed.createComponent(WorkFocusFixture);
    const back = vi.fn();
    work.componentInstance.opened.subscribe(back);
    work.detectChanges();
    const root = work.nativeElement as HTMLElement;
    expect(root.textContent).toContain('Conversation A');
    expect(root.textContent).not.toContain('Conversation B');
    root.querySelector<HTMLButtonElement>('[data-testid="current-voice-open"]')?.click();
    expect(back).toHaveBeenCalledExactlyOnceWith(A);
    expect(f.end).not.toHaveBeenCalled();
    const end = root.querySelector<HTMLButtonElement>('[data-testid="voice-session-toggle"]')!;
    end.focus();
    end.click();
    await work.whenStable();
    await f.render();
    work.detectChanges();
    expect(f.end).toHaveBeenCalledExactlyOnceWith(
      session(A),
      expect.objectContaining({ reason: 'hangup' }),
      expect.anything(),
    );
    expect(root.querySelector('[data-testid="current-voice-thread"]')?.textContent).toContain('Conversation A');
    expect(end.getAttribute('aria-label')).toBe('Resume voice session');
    expect(document.activeElement).toBe(end);
    expect(f.create).toHaveBeenCalledOnce();
  });

  it.each(['prompt End', 'expiry', 'expiry after leaving the prompt'])(
    'keeps work focus through %s',
    async (action) => {
      const f = mount();
      await f.open();
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
      f.get('voice-session-toggle').click();
      await f.tick(0);
      f.store.closeVoiceView();
      const work = TestBed.createComponent(WorkFocusFixture);
      const root = work.nativeElement as HTMLElement;
      work.detectChanges();
      await f.tick(30_000);
      work.detectChanges();
      const continueButton = root.querySelector<HTMLButtonElement>('[data-testid="voice-continue"]')!;
      continueButton.focus();
      const other = root.querySelector<HTMLButtonElement>('[data-testid="work-action"]')!;
      if (action === 'prompt End') {
        const end = root.querySelector<HTMLButtonElement>('[data-testid="voice-inactivity-end"]')!;
        end.focus();
        end.click();
      } else if (action === 'expiry after leaving the prompt') {
        other.focus();
      }
      await f.tick(action === 'prompt End' ? 0 : 5_000);
      work.detectChanges();
      expect(f.end).toHaveBeenCalledExactlyOnceWith(
        session(A),
        expect.objectContaining({ reason: action === 'prompt End' ? 'hangup' : 'inactivity' }),
        expect.anything(),
      );
      expect(root.querySelector('[data-testid="voice-inactivity"]')).toBeNull();
      expect(document.activeElement).toBe(
        action === 'expiry after leaving the prompt' ? other : root.querySelector('[data-testid="work-heading"]'),
      );
    },
  );

  it('does not restore an expired prompt into a replacement work view', async () => {
    const f = mount();
    await f.open();
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    f.get('voice-session-toggle').click();
    await f.tick(0);
    f.store.closeVoiceView();
    const work = TestBed.createComponent(WorkFocusFixture);
    const root = work.nativeElement as HTMLElement;
    work.detectChanges();
    await f.tick(30_000);
    work.detectChanges();
    const keep = root.querySelector<HTMLButtonElement>('[data-testid="voice-continue"]')!;
    keep.focus();
    work.componentInstance.replaced.set(true);
    work.detectChanges();
    expect(document.activeElement).toBe(keep);
    await f.tick(5_000);
    work.detectChanges();
    expect(f.end).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(document.body);
  });

  it('distinguishes durable storage from an uncertain application result', async () => {
    const f = mount();
    await f.open();
    await f.click('voice-session-toggle');
    f.submit.mockImplementationOnce(async (_session, input) =>
      ok({ inputId: input.inputId, inputStatus: 'unknown', messageId: 'stored', historySeq: 2 }),
    );
    f.type('Durably stored input');
    await f.click('voice-send');
    expect(f.get('voice-input-status').textContent).toContain('Your message was saved');
    expect(f.get('voice-input-status').textContent).toContain('could not confirm whether it was applied');
    expect(f.get('voice-retry-input')).toBeTruthy();
  });
});
