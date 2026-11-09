import { PcmTap } from './voice-capture';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function microphone(getUserMedia: () => Promise<MediaStream>) {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  return () => {
    if (descriptor) Object.defineProperty(navigator, 'mediaDevices', descriptor);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
  };
}

describe('dictation PCM tap', () => {
  it('keeps 16 kHz capture and forwards the remaining samples once during normal stop', async () => {
    const stop = vi.fn();
    const close = vi.fn(async () => undefined);
    const disconnect = vi.fn();
    const restore = microphone(async () => ({ getTracks: () => [{ stop }] }) as unknown as MediaStream);
    const processor = { connect: vi.fn(), disconnect, onaudioprocess: (_event: unknown) => undefined };
    const node = { connect: vi.fn(), disconnect };
    const context = vi.fn(function () {
      return {
        resume: async () => undefined,
        close,
        destination: {},
        createMediaStreamSource: () => node,
        createGain: () => ({ ...node, gain: { value: 1 } }),
        createScriptProcessor: () => processor,
      };
    });
    vi.stubGlobal('AudioContext', context);
    try {
      const controller = new AbortController();
      const receive = vi.fn();
      const tap = await PcmTap.open(receive, controller.signal);
      processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array([0.25, -0.25]) } });
      expect(receive).not.toHaveBeenCalled();
      await Promise.all([tap.stop(), tap.stop()]);
      controller.abort();
      expect(context).toHaveBeenCalledWith({ sampleRate: 16_000 });
      expect(receive).toHaveBeenCalledExactlyOnceWith(new Float32Array([0.25, -0.25]));
      expect(stop).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(3);
    } finally {
      restore();
      vi.unstubAllGlobals();
    }
  });

  it('stops a late stream before creating a context or forwarding a chunk', async () => {
    const pending = deferred<MediaStream>();
    const stop = vi.fn();
    const restore = microphone(() => pending.promise);
    const createContext = vi.fn(function () {
      throw new Error('The retired tap must not allocate a context.');
    });
    vi.stubGlobal('AudioContext', createContext);
    try {
      const controller = new AbortController();
      const receive = vi.fn();
      const opening = PcmTap.open(receive, controller.signal);
      controller.abort();
      pending.resolve({ getTracks: () => [{ stop }] } as unknown as MediaStream);
      await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(createContext).not.toHaveBeenCalled();
      expect(receive).not.toHaveBeenCalled();
    } finally {
      restore();
      vi.unstubAllGlobals();
    }
  });

  it('stops its stream if the context constructor throws', async () => {
    const stop = vi.fn();
    const restore = microphone(async () => ({ getTracks: () => [{ stop }] }) as unknown as MediaStream);
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new Error('Audio unavailable');
        }
      },
    );
    try {
      await expect(PcmTap.open(vi.fn())).rejects.toThrow('Audio unavailable');
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      restore();
      vi.unstubAllGlobals();
    }
  });
});
