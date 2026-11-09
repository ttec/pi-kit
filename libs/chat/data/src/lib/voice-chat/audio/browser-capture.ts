import { type VoiceAudioFormat, VOICE_AUDIO_LIMITS } from '@pi-kit/protocol';

export type BrowserCaptureMessage =
  | { kind: 'block'; samples: Float32Array; through: number }
  | { kind: 'finished'; samples?: undefined }
  | { kind: 'finished'; samples: Float32Array; through: number }
  | { kind: 'overflow' };

export interface CaptureEvents {
  message(message: BrowserCaptureMessage, hasLiveInput: boolean): void;
  deviceLost(): void;
  processorError(): void;
}

export interface CaptureRates {
  contextHz: number;
  deviceHz?: number;
}

const workletName = 'pk-voice-capture';

export function loadCaptureWorklet(context: AudioContext): Promise<void> {
  return context.audioWorklet.addModule(new URL('audio/voice-capture-worklet.js', document.baseURI).href);
}

export async function selectDefaultAudioOutput(context: AudioContext): Promise<boolean> {
  const output = context as AudioContext & { setSinkId?: (id: string) => Promise<void> };
  if (!output.setSinkId) return false;
  await output.setSinkId('');
  return true;
}

export class BrowserVoiceCapture {
  private disposed = false;

  private constructor(
    private readonly stream: MediaStream,
    private readonly node: AudioWorkletNode,
    private readonly source: MediaStreamAudioSourceNode,
    private readonly mute: GainNode,
    private readonly events: CaptureEvents,
    readonly rates: CaptureRates,
  ) {}

  static async open(
    context: AudioContext,
    format: VoiceAudioFormat,
    signal: AbortSignal,
    events: CaptureEvents,
  ): Promise<BrowserVoiceCapture> {
    signal.throwIfAborted();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    let node: AudioWorkletNode | undefined;
    let source: MediaStreamAudioSourceNode | undefined;
    let mute: GainNode | undefined;
    try {
      signal.throwIfAborted();
      const track = stream.getAudioTracks().find(({ readyState }) => readyState === 'live');
      if (!track) throw new DOMException('No live microphone track.', 'NotFoundError');

      node = new AudioWorkletNode(context, workletName, {
        processorOptions: {
          sampleRateHz: format.sampleRateHz,
          blockSamples: format.captureBlockSamples,
          capacitySamples: (format.sampleRateHz * VOICE_AUDIO_LIMITS.captureQueueMs) / 1000,
        },
      });
      source = context.createMediaStreamSource(stream);
      mute = context.createGain();
      mute.gain.value = 0;
      source.connect(node);
      node.connect(mute);
      mute.connect(context.destination);
      const capture = new BrowserVoiceCapture(stream, node, source, mute, events, {
        contextHz: context.sampleRate,
        deviceHz: track.getSettings().sampleRate,
      });
      node.port.onmessage = ({ data }: MessageEvent<BrowserCaptureMessage>) => {
        // A muted track can still deliver browser-generated zeroes into the audio graph.
        events.message(data, track.readyState === 'live' && track.enabled && !track.muted);
      };
      node.onprocessorerror = events.processorError;
      for (const track of stream.getAudioTracks()) track.addEventListener('ended', events.deviceLost);
      return capture;
    } catch (error) {
      node?.port.close();
      node?.disconnect();
      source?.disconnect();
      mute?.disconnect();
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
  }

  acknowledge(through: number): void {
    if (!this.disposed) this.node.port.postMessage({ kind: 'ack', through });
  }

  finish(): void {
    if (!this.disposed) this.node.port.postMessage({ kind: 'finish' });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.node.port.onmessage = null;
    this.node.onprocessorerror = null;
    this.node.port.close();
    this.source.disconnect();
    this.node.disconnect();
    this.mute.disconnect();
    for (const track of this.stream.getTracks()) {
      track.removeEventListener('ended', this.events.deviceLost);
      track.stop();
    }
  }
}
