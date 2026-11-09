import { Component, forwardRef, input, viewChild } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ChatState, CopilotChatInput } from '@copilotkit/angular';
import {
  appSettingsSettings,
  provideMockApi,
  transcribeAbort,
  transcribeChunk,
  transcribeEnd,
  transcribeRecording,
  transcribeStartLive,
  transcribeStatus,
} from '@pi-kit/api';
import { ChatStore, VoiceStore, VoiceSurfaceCapture } from '@pi-kit/chat/data';
import { DialogStore, ToastStore, UiStore, ViewPrefs } from '@pi-kit/data-access';
import type { TranscribeStatus } from '@pi-kit/protocol';
import { ChangesStore } from '@pi-kit/review/api';
import { GraphStore } from '@pi-kit/session-tree/api';
// The real container runs its own construction, effects and destruction. Only the recorder UI is a fixture.
import { InputContainer } from './input-container';

function createRecorder() {
  let disposed = false;
  let state = 'idle';
  let lastError: ((error: Error) => void) | undefined;
  return {
    start: vi.fn(async () => {
      if (!disposed) state = 'recording';
    }),
    stop: vi.fn(async () => {
      if (disposed) throw new Error('Recorder has been disposed');
      state = 'idle';
      return new Blob();
    }),
    dispose: vi.fn(() => {
      disposed = true;
    }),
    getState: () => state,
    error: {
      subscribe: (listener: (error: Error) => void) => {
        lastError = listener;
        return { unsubscribe: () => undefined };
      },
    },
    lateError: () => lastError?.(new Error('Retired recorder error')),
  };
}
const recorders: ReturnType<typeof createRecorder>[] = [];

@Component({
  selector: 'pk-recorder-test-mount',
  template: '',
})
class RecorderTestMount {
  readonly recorder = createRecorder();

  constructor() {
    recorders.push(this.recorder);
  }
}

@Component({
  selector: 'pk-recorder-test-input',
  providers: [{ provide: CopilotChatInput, useExisting: forwardRef(() => RecorderTestInput) }],
  imports: [RecorderTestMount],
  template: '@if (wanted()) { <pk-recorder-test-mount /> }',
})
class RecorderTestInput {
  readonly wanted = input(false);
  private readonly mount = viewChild(RecorderTestMount);

  audioRecorderRef() {
    return this.mount()?.recorder;
  }
}

const ready: TranscribeStatus = {
  engine: 'wasm',
  note: '',
  model: {
    name: 'Whistle',
    file: 'whistle.cact',
    bytes: 1,
    sha256: 'ab'.repeat(32),
    source: '',
    license: '',
    state: 'ready',
    path: '/fixture',
  },
  decoders: { ffmpeg: false },
  python: { available: null },
  languages: ['en'],
  loaded: true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe('InputContainer dictation lifetime', () => {
  let previousDesktop: typeof window.piKit;
  let previousMedia: PropertyDescriptor | undefined;
  const desktop = window as unknown as { piKit?: unknown };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    recorders.length = 0;
    previousDesktop = window.piKit;
    previousMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    delete desktop.piKit;
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    if (previousDesktop === undefined) delete desktop.piKit;
    else desktop.piKit = previousDesktop;
    if (previousMedia) Object.defineProperty(navigator, 'mediaDevices', previousMedia);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function setup() {
    const stoppedTap = vi.fn();
    const abort = vi.fn(async () => undefined);
    const chunk = vi.fn(async () => undefined);
    const upload = vi.fn(async () => undefined);
    const finish = vi.fn(async () => ({ text: 'unexpected' }));
    let session = 0;
    const openTap = vi.fn(async () => ({ getTracks: () => [{ stop: stoppedTap }] }));
    const node = { connect: vi.fn(), disconnect: vi.fn() };
    const processor = { ...node, onaudioprocess: (_event: unknown) => undefined };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: openTap } });
    vi.stubGlobal(
      'AudioContext',
      class {
        destination = {};
        resume = async () => undefined;
        close = async () => undefined;
        createMediaStreamSource() {
          return node;
        }
        createGain() {
          return { ...node, gain: { value: 1 } };
        }
        createScriptProcessor() {
          return processor;
        }
      },
    );
    TestBed.configureTestingModule({
      providers: [
        { provide: ChatStore, useValue: { threadId: () => 'thread', messages: () => [] } },
        { provide: GraphStore, useValue: {} },
        { provide: ChangesStore, useValue: {} },
        { provide: ChatState, useValue: {} },
        { provide: ToastStore, useValue: { show: vi.fn() } },
        { provide: UiStore, useValue: { settings: () => null, palette: () => false } },
        { provide: DialogStore, useValue: { current: () => undefined } },
        { provide: ViewPrefs, useValue: { combos: () => ({}) } },
        ...provideMockApi(
          [
            [appSettingsSettings, async () => ({}), () => []],
            [transcribeStatus, async () => ready, () => []],
            [transcribeStartLive, async () => ({ id: `dictation-${++session}` }), () => []],
            [transcribeAbort, abort, (o) => [o.path?.['id']]],
            [transcribeChunk, chunk, (o) => [o.path?.['id']]],
            [transcribeEnd, finish, (o) => [o.path?.['id']]],
            [transcribeRecording, upload, () => []],
          ],
          [[/^\/api\/transcribe\/live\/[^/]+\/events$/, async () => undefined, () => []]],
        ),
      ],
    });
    TestBed.overrideComponent(InputContainer, {
      set: {
        imports: [RecorderTestInput],
        template: '<pk-recorder-test-input [wanted]="dictationRecorderWanted()" />',
      },
    });
    const mount = () => {
      const component = TestBed.createComponent(InputContainer);
      component.detectChanges();
      return component;
    };
    const fixture = mount();
    await vi.advanceTimersByTimeAsync(0);
    return {
      fixture,
      mount,
      voice: TestBed.inject(VoiceStore),
      surface: TestBed.inject(VoiceSurfaceCapture),
      abort,
      stoppedTap,
      openTap,
      chunk,
      upload,
      finish,
      lateChunk: () => processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(16000) } }),
    };
  }

  it('cancels permission when the whole host is removed before a recorder mounts', async () => {
    const f = await setup();
    const permission = deferred<{ granted: boolean }>();
    const requestMicrophone = vi.fn(() => permission.promise);
    desktop.piKit = { requestMicrophone };
    const starting = f.voice.start(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(requestMicrophone).toHaveBeenCalledTimes(1);
    f.fixture.destroy();
    const live = f.surface.reserveLive();
    expect(live).toBeDefined();
    permission.resolve({ granted: true });
    await starting;
    expect(f.voice.recorderWanted()).toBe(false);
    expect(recorders).toHaveLength(0);
    expect(f.openTap).not.toHaveBeenCalled();
    expect(f.surface.acquire('dictation')).toBeUndefined();
    live?.release();
    const key = new KeyboardEvent('keydown', {
      key: ' ',
      code: 'Space',
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(key);
    await f.voice.start(false);
    expect(key.defaultPrevented).toBe(false);
    expect(requestMicrophone).toHaveBeenCalledTimes(1);
    const available = f.surface.reserveLive();
    expect(available).toBeDefined();
    available?.release();
  });

  it('retires an open PCM tap when Angular destroys the whole composer', async () => {
    const f = await setup();
    const starting = f.voice.start(false);
    await vi.advanceTimersByTimeAsync(0);
    f.fixture.detectChanges();
    await starting;
    expect(f.voice.phase()).toBe('listening');
    expect(f.openTap).toHaveBeenCalledTimes(1);
    f.fixture.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.voice.phase()).toBe('idle');
    expect(f.stoppedTap).toHaveBeenCalledTimes(1);
    expect(f.abort).toHaveBeenCalledWith('dictation-1');
    const live = f.surface.reserveLive();
    expect(live).toBeDefined();
    f.lateChunk();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.chunk).not.toHaveBeenCalled();
    live?.release();
  });

  it('does not retire the next host when Angular destroys the previous composer', async () => {
    const f = await setup();
    const old = f.voice.start(false);
    await vi.advanceTimersByTimeAsync(0);
    f.fixture.detectChanges();
    await old;
    const oldAbort = deferred<undefined>();
    f.abort.mockReturnValueOnce(oldAbort.promise);
    const nextHost = f.mount();
    const next = f.voice.start(false);
    await vi.advanceTimersByTimeAsync(0);
    nextHost.detectChanges();
    await next;
    expect(f.voice.phase()).toBe('listening');
    expect(f.stoppedTap).toHaveBeenCalledTimes(1);
    f.fixture.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.abort).toHaveBeenCalledExactlyOnceWith('dictation-1');
    oldAbort.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.voice.phase()).toBe('listening');
    expect(f.stoppedTap).toHaveBeenCalledTimes(1);
    expect(recorders[0].dispose).toHaveBeenCalledTimes(1);
    expect(f.surface.reserveLive()).toBeUndefined();
    nextHost.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stoppedTap).toHaveBeenCalledTimes(2);
  });

  it('releases the detached host without waiting for a recorder result or uploading it later', async () => {
    const f = await setup();
    const starting = f.voice.start(false);
    await vi.advanceTimersByTimeAsync(0);
    f.fixture.detectChanges();
    await starting;
    await vi.advanceTimersByTimeAsync(1500);
    const blob = deferred<Blob>();
    recorders[0].stop.mockReturnValueOnce(blob.promise);
    const stopping = f.voice.stop();
    expect(f.voice.phase()).toBe('transcribing');
    f.fixture.destroy();
    expect(f.stoppedTap).toHaveBeenCalledTimes(1);
    expect(recorders[0].dispose).toHaveBeenCalledTimes(1);
    expect(f.voice.phase()).toBe('idle');
    const next = f.surface.reserveLive();
    expect(next).toBeDefined();
    blob.resolve(new Blob(['late']));
    await stopping;
    expect(f.finish).not.toHaveBeenCalled();
    expect(f.upload).not.toHaveBeenCalled();
    expect(f.surface.acquire('dictation')).toBeUndefined();
    next?.release();
  });

  it('mounts a fresh recorder after cancel and immediate restart in the same composer', async () => {
    const f = await setup();
    const first = f.voice.start(false);
    await vi.advanceTimersByTimeAsync(0);
    f.fixture.detectChanges();
    await first;
    const old = recorders[0];
    expect(old.getState()).toBe('recording');
    const element = f.fixture.nativeElement as HTMLElement;
    const oldMount = element.querySelector('pk-recorder-test-mount');
    expect(oldMount).not.toBeNull();

    void f.voice.cancel();
    const restarted = f.voice.start(false);
    await Promise.resolve();
    // Nothing has rendered the cancellation between the two start attempts.
    expect(old.dispose).toHaveBeenCalledTimes(1);
    expect(element.querySelector('pk-recorder-test-mount')).toBe(oldMount);
    expect(f.voice.recorderWanted()).toBe(false);
    f.fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(0);
    f.fixture.detectChanges();
    old.lateError();
    await vi.advanceTimersByTimeAsync(0);
    expect(recorders).toHaveLength(2);
    await restarted;
    expect(recorders[1].getState()).toBe('recording');
    expect(f.voice.phase()).toBe('listening');
    await vi.advanceTimersByTimeAsync(1500);
    await f.voice.stop();
    expect(old.stop).not.toHaveBeenCalled();
    expect(recorders[1].stop).toHaveBeenCalledTimes(1);
    expect(f.finish).toHaveBeenCalledExactlyOnceWith('dictation-2');
  });

  it('releases a restart waiting for the old child when the composer is destroyed', async () => {
    const f = await setup();
    const first = f.voice.start(false);
    await vi.advanceTimersByTimeAsync(0);
    f.fixture.detectChanges();
    await first;
    const element = f.fixture.nativeElement as HTMLElement;
    const oldMount = element.querySelector('pk-recorder-test-mount');
    expect(oldMount).not.toBeNull();
    void f.voice.cancel();
    const waiting = f.voice.start(false);
    await Promise.resolve();
    expect(f.voice.phase()).toBe('starting');
    expect(f.voice.recorderWanted()).toBe(false);
    expect(element.querySelector('pk-recorder-test-mount')).toBe(oldMount);
    f.fixture.destroy();
    const available = f.surface.reserveLive();
    expect(available).toBeDefined();
    await waiting;
    expect(recorders).toHaveLength(1);
    expect(f.voice.phase()).toBe('idle');
    expect(f.surface.acquire('dictation')).toBeUndefined();
    available?.release();
  });
});
