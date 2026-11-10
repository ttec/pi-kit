import {
  SessionRefSchema,
  VoiceAudioConnectionSchema,
  VOICE_AUDIO_LIMITS,
  type SessionRef,
  type VoiceSurfaceCaptureClaim,
  type VoiceSurfaceCapturePort,
} from '@pi-kit/protocol';
import {
  BrowserVoiceCapture,
  loadCaptureWorklet,
  selectDefaultAudioOutput,
  type BrowserCaptureMessage,
  type CaptureRates,
} from './browser-capture';
import { BrowserVoicePlayback } from './browser-playback';
import { VoiceAudioLink, type AudioLinkIssue } from './voice-audio-link';
import type { ConnectVoiceAudio, VoiceAudioTransport } from './voice-audio-transport';

export type { VoiceAudioTransport, VoiceAudioTransportEvents } from './voice-audio-transport';

type AudioIssue =
  AudioLinkIssue | 'capture-busy' | 'device-denied' | 'device-lost' | 'device-unavailable' | 'missing-frames';
type OutputState = 'default' | 'switching' | 'unavailable';

export interface BrowserVoiceAudioState {
  phase: 'idle' | 'starting' | 'active' | 'switching' | 'reconnecting' | 'reconnect-required';
  issue?: AudioIssue;
  output?: OutputState;
  captureRates?: CaptureRates;
}

export interface BrowserVoiceAudioMetrics {
  droppedFrames: number;
  underruns: number;
  overflows: number;
  abortMeasurement: boolean;
}

interface BrowserVoiceAudioOptions {
  capturePort: VoiceSurfaceCapturePort;
  connect: ConnectVoiceAudio;
  state(state: BrowserVoiceAudioState): void;
}

interface CaptureSlot {
  epoch: number;
  controller: AbortController;
  source?: BrowserVoiceCapture;
  finishing?: Promise<void>;
  finish?: (completed: boolean) => void;
}

interface Attempt {
  controller: AbortController;
  claim?: VoiceSurfaceCaptureClaim;
  context?: AudioContext;
  transport?: VoiceAudioTransport;
  link?: VoiceAudioLink;
  capture?: CaptureSlot;
  playback?: BrowserVoicePlayback;
  watchdog?: ReturnType<typeof setTimeout>;
  outputTimer?: ReturnType<typeof setTimeout>;
  unwatchDevices?: () => void;
  switching: boolean;
  switchAgain: boolean;
  output?: OutputState;
  outputChanging?: boolean;
  outputAgain?: boolean;
  deviceIssue?: AudioIssue;
  ending: boolean;
  faulted: boolean;
  automatic: boolean;
  retry?: Promise<void>;
}

const missingFramesMs = 10_000;
const workletFinishMs = 1000;
const sinkSwitchMs = 1000;

function sameSession(left: SessionRef, right: SessionRef): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.generation === right.generation &&
    left.voiceChatRef.instanceId === right.voiceChatRef.instanceId &&
    left.voiceChatRef.voiceChatId === right.voiceChatRef.voiceChatId
  );
}

function deviceIssue(error: unknown): AudioIssue {
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError'))
    return 'device-denied';
  if (error instanceof DOMException && error.name === 'NotFoundError') return 'device-lost';
  return 'device-unavailable';
}

/** Owns browser resources for an already-selected session. The shell owns the conversation and its end action. */
export class BrowserVoiceAudio {
  private session: SessionRef | undefined;
  private attempt: Attempt | undefined;
  private lastConnectionId: string | undefined;
  private counters = { droppedFrames: 0, underruns: 0, overflows: 0, abortMeasurement: false };
  private overflowTimes: number[] = [];

  constructor(private readonly options: BrowserVoiceAudioOptions) {}

  async start(session: SessionRef): Promise<void> {
    if (this.session) return;
    this.session = SessionRefSchema.parse(session);
    this.counters = { droppedFrames: 0, underruns: 0, overflows: 0, abortMeasurement: false };
    this.overflowTimes = [];
    await this.open(this.session, 'starting');
  }

  reconnect(): Promise<void> {
    const session = this.session;
    const attempt = this.attempt;
    if (!session || (attempt && !attempt.faulted)) return Promise.resolve();
    if (!attempt) return this.open(session, 'reconnecting');
    return (attempt.retry ??= this.retryAfterRetirement(attempt, session));
  }

  interruptPlayback(): Promise<void> {
    return this.attempt?.link?.interruptPlayback() ?? Promise.resolve();
  }

  /** The owner may flush a normal capture tail before ending its still-current admission. */
  async flushCapture(): Promise<boolean> {
    const attempt = this.attempt;
    if (!attempt || !this.current(attempt) || !attempt.link) return false;
    attempt.ending = true;
    clearTimeout(attempt.watchdog);
    attempt.playback?.clear();
    try {
      await this.finishCapture(attempt);
      return this.current(attempt);
    } catch {
      if (this.current(attempt)) this.requireReconnect(attempt, 'connection-lost');
      return false;
    }
  }

  /** Revocation/end invalidates the attempt immediately, including any unfinished tail. */
  close(): void {
    this.session = undefined;
    this.lastConnectionId = undefined;
    this.retire();
    this.options.state({ phase: 'idle' });
  }

  metrics(): BrowserVoiceAudioMetrics {
    const playback = this.attempt?.playback;
    return {
      ...this.counters,
      droppedFrames: this.counters.droppedFrames + (playback?.droppedFrames ?? 0),
      underruns: this.counters.underruns + (playback?.underruns ?? 0),
    };
  }

  private async retryAfterRetirement(attempt: Attempt, session: SessionRef): Promise<void> {
    await attempt.link?.retirement;
    if (this.attempt !== attempt || this.session !== session) return;
    this.retire();
    await this.open(session, 'reconnecting');
  }

  private async open(session: SessionRef, phase: 'starting' | 'reconnecting', automatic = false): Promise<void> {
    const claim = this.options.capturePort.acquire('liveVoice');
    if (!claim) {
      this.options.state({ phase: 'reconnect-required', issue: 'capture-busy' });
      return;
    }

    const attempt: Attempt = {
      controller: new AbortController(),
      claim,
      switching: false,
      switchAgain: false,
      ending: false,
      faulted: false,
      automatic,
    };
    this.attempt = attempt;
    this.options.state({ phase });
    if (!this.current(attempt)) return;

    // Native media acquisition cannot be cancelled. Settle the caller promptly and
    // let initialization dispose any native resource returned after cancellation.
    const signal = attempt.controller.signal;
    let cancel!: () => void;
    const stopped = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await Promise.race([this.initialize(attempt, session), stopped]);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  private async initialize(attempt: Attempt, session: SessionRef): Promise<void> {
    let issue: AudioIssue = 'device-unavailable';
    try {
      const context = (attempt.context = new AudioContext());
      // Begin resume inside the initiating user action, even if transport admission takes time.
      const resumed = context.resume().then(
        () => true,
        () => false,
      );
      this.watch(attempt, false);
      issue = 'connection-lost';
      const transport = await this.options.connect(session, attempt.controller.signal);
      if (!this.current(attempt)) {
        if (transport !== this.attempt?.transport) transport.close();
        return;
      }
      attempt.transport = transport;
      issue = 'protocol-error';
      const connection = VoiceAudioConnectionSchema.parse(transport.connection);
      if (!sameSession(session, connection.session) || connection.connectionId === this.lastConnectionId) {
        this.requireReconnect(attempt, 'protocol-error');
        return;
      }
      this.lastConnectionId = connection.connectionId;

      if (connection.playbackEpoch !== undefined) {
        attempt.playback = new BrowserVoicePlayback(context, connection.negotiation.format.sampleRateHz);
        attempt.output = 'default';
      }
      const counters = this.counters;
      const link = (attempt.link = new VoiceAudioLink(transport, connection, {
        playback: (pcm) => {
          if (attempt.ending) {
            counters.droppedFrames++;
            return true;
          }
          try {
            return attempt.playback?.push(pcm) ?? true;
          } catch {
            this.requireReconnect(attempt, 'device-unavailable');
            return true;
          }
        },
        clearPlayback: () => attempt.playback?.clear(),
        finishPlayback: () => attempt.playback?.finishSegment(),
        dropped: (count) => {
          counters.droppedFrames += count;
        },
        overflow: () => this.noteOverflow(),
        failed: (fault) => this.requireReconnect(attempt, fault, true),
      }));
      link.listen();
      if (!this.current(attempt)) return;
      this.watch(attempt, false, 'device-unavailable');

      issue = 'device-unavailable';
      if (!(await resumed)) throw new Error('The audio context did not resume.');
      if (!this.current(attempt)) return;
      if (link.captureEpoch !== undefined) {
        await loadCaptureWorklet(context);
        if (!this.current(attempt)) return;
        await this.openCapture(attempt);
      }
      if (!this.current(attempt) || attempt.ending) return;
      if (link.captureEpoch === undefined) clearTimeout(attempt.watchdog);
      else this.watch(attempt, true);
      const devices = navigator.mediaDevices;
      const changed = () => this.devicesChanged(attempt);
      devices?.addEventListener('devicechange', changed);
      attempt.unwatchDevices = () => devices?.removeEventListener('devicechange', changed);
      this.publish(attempt, 'active');
    } catch (error) {
      if (this.current(attempt))
        this.requireReconnect(attempt, issue === 'device-unavailable' ? deviceIssue(error) : issue);
    }
  }

  private current(attempt: Attempt): boolean {
    return this.attempt === attempt && !attempt.faulted && !attempt.controller.signal.aborted;
  }

  private async openCapture(attempt: Attempt): Promise<void> {
    const { link, context } = attempt;
    if (!link || !context || attempt.ending) return;
    const epoch = link.captureEpoch;
    if (epoch === undefined) return;
    const slot: CaptureSlot = { epoch, controller: new AbortController() };
    attempt.capture = slot;
    const source = await BrowserVoiceCapture.open(context, link.connection.negotiation.format, slot.controller.signal, {
      message: (message, hasLiveInput) => this.captureMessage(attempt, slot, message, hasLiveInput),
      deviceLost: () => {
        if (this.current(attempt) && attempt.capture === slot && !attempt.ending) {
          attempt.deviceIssue = 'device-lost';
          this.devicesChanged(attempt);
        }
      },
      processorError: () => {
        if (this.current(attempt) && attempt.capture === slot) this.requireReconnect(attempt, 'device-unavailable');
      },
    });
    if (!this.current(attempt) || attempt.capture !== slot || attempt.ending) source.dispose();
    else slot.source = source;
  }

  private captureMessage(
    attempt: Attempt,
    slot: CaptureSlot,
    message: BrowserCaptureMessage,
    hasLiveInput: boolean,
  ): void {
    if (!this.current(attempt) || attempt.capture !== slot) return;
    if (message.kind === 'overflow') {
      this.counters.droppedFrames++;
      attempt.link?.overflow('capture');
      return;
    }
    if (message.kind === 'block' && hasLiveInput && !attempt.ending) {
      attempt.automatic = false;
      this.watch(attempt, true);
    }
    if (message.samples) {
      const through = message.through;
      attempt.link?.enqueueCapture({
        samples: message.samples,
        epoch: slot.epoch,
        final: message.kind === 'finished',
        acknowledge: () => {
          if (this.current(attempt) && attempt.capture === slot) slot.source?.acknowledge(through);
        },
      });
    }
    if (message.kind === 'finished') slot.finish?.(true);
  }

  private watch(attempt: Attempt, expected: boolean, startupIssue: AudioIssue = 'connection-lost'): void {
    clearTimeout(attempt.watchdog);
    attempt.watchdog = setTimeout(() => {
      const session = this.session;
      if (!session || !this.current(attempt) || attempt.ending) return;
      if (!expected || attempt.automatic) {
        this.requireReconnect(attempt, expected ? 'missing-frames' : startupIssue);
        return;
      }
      this.retire();
      void this.open(session, 'reconnecting', true);
    }, missingFramesMs);
  }

  private devicesChanged(attempt: Attempt): void {
    if (!this.current(attempt) || attempt.ending) return;
    this.switchOutput(attempt);
    if (attempt.switching) {
      attempt.switchAgain = true;
      return;
    }
    attempt.switching = true;
    void this.switchDevices(attempt);
  }

  private async switchDevices(attempt: Attempt): Promise<void> {
    this.publish(attempt, 'switching', attempt.deviceIssue);
    try {
      if (!this.current(attempt) || attempt.ending) return;
      const { link } = attempt;
      if (link && link.captureEpoch !== undefined) {
        await this.finishCapture(attempt);
        if (!this.current(attempt) || attempt.ending) return;
        await link.advanceCapture();
        if (!this.current(attempt) || attempt.ending) return;
        try {
          await this.openCapture(attempt);
          attempt.deviceIssue = undefined;
        } catch (error) {
          if (this.current(attempt)) attempt.deviceIssue = deviceIssue(error);
        }
      }
    } catch {
      if (this.current(attempt)) this.requireReconnect(attempt, 'connection-lost');
    } finally {
      if (this.current(attempt) && !attempt.ending) {
        if (attempt.switchAgain) {
          attempt.switchAgain = false;
          void this.switchDevices(attempt);
        } else {
          attempt.switching = false;
          this.publish(attempt, 'active', attempt.deviceIssue);
        }
      }
    }
  }

  private switchOutput(attempt: Attempt): void {
    const { context } = attempt;
    if (!context || !attempt.playback) return;
    if (attempt.outputChanging) {
      attempt.outputAgain = true;
      return;
    }
    attempt.outputChanging = true;
    attempt.output = 'switching';
    const publish = (output: OutputState) => {
      if (!this.current(attempt) || attempt.ending) return;
      attempt.output = output;
      this.publish(attempt, attempt.switching ? 'switching' : 'active', attempt.deviceIssue);
    };
    const settle = (output: OutputState) => {
      clearTimeout(attempt.outputTimer);
      attempt.outputChanging = false;
      if (!this.current(attempt) || attempt.ending) return;
      if (attempt.outputAgain) {
        attempt.outputAgain = false;
        this.switchOutput(attempt);
        publish('switching');
      } else {
        publish(output);
      }
    };
    attempt.outputTimer = setTimeout(() => publish('unavailable'), sinkSwitchMs);
    void selectDefaultAudioOutput(context).then(
      (selected) => settle(selected ? 'default' : 'unavailable'),
      () => settle('unavailable'),
    );
  }

  private async finishCapture(attempt: Attempt): Promise<void> {
    const slot = attempt.capture;
    if (!slot) return;
    if (!slot.source) {
      this.dropCapture(attempt);
      return;
    }
    slot.finishing ??= this.finishSlot(attempt, slot, slot.source);
    await slot.finishing;
  }

  private async finishSlot(attempt: Attempt, slot: CaptureSlot, source: BrowserVoiceCapture): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const finished = new Promise<boolean>((resolve) => {
        slot.finish = resolve;
      });
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('The capture worklet did not drain.')), workletFinishMs);
      });
      const drained = finished.then(async (completed) => {
        if (!completed) throw new Error('The capture worklet stopped.');
        source.dispose();
        await attempt.link?.drainCapture();
      });
      source.finish();
      await Promise.race([drained, deadline]);
    } finally {
      clearTimeout(timer);
      if (attempt.capture === slot) this.dropCapture(attempt);
    }
  }

  private dropCapture(attempt: Attempt): void {
    const slot = attempt.capture;
    attempt.capture = undefined;
    slot?.controller.abort();
    slot?.finish?.(false);
    slot?.source?.dispose();
  }

  private publish(attempt: Attempt, phase: BrowserVoiceAudioState['phase'], issue?: AudioIssue): void {
    this.options.state({ phase, issue, output: attempt.output, captureRates: attempt.capture?.source?.rates });
  }

  private noteOverflow(): void {
    const now = performance.now();
    this.counters.overflows++;
    this.overflowTimes = this.overflowTimes.filter((time) => now - time <= VOICE_AUDIO_LIMITS.overflowWindowMs);
    this.overflowTimes.push(now);
    if (this.overflowTimes.length >= VOICE_AUDIO_LIMITS.overflowLimit) {
      this.counters.abortMeasurement = true;
      this.overflowTimes.shift();
    }
  }

  private requireReconnect(attempt: Attempt, issue: AudioIssue, linkRetiring = false): void {
    if (!this.current(attempt)) return;
    attempt.faulted = true;
    if (!linkRetiring) this.closeTransport(attempt);
    this.disposeDevices(attempt);
    this.options.state({ phase: 'reconnect-required', issue });
  }

  private retire(): void {
    const attempt = this.attempt;
    this.attempt = undefined;
    if (!attempt) return;
    this.closeTransport(attempt);
    this.disposeDevices(attempt);
  }

  private disposeDevices(attempt: Attempt): void {
    attempt.controller.abort();
    clearTimeout(attempt.watchdog);
    clearTimeout(attempt.outputTimer);
    attempt.unwatchDevices?.();
    attempt.unwatchDevices = undefined;
    this.dropCapture(attempt);
    const playback = attempt.playback;
    attempt.playback = undefined;
    if (playback) {
      playback.clear();
      this.counters.underruns += playback.underruns;
      this.counters.droppedFrames += playback.droppedFrames;
    }
    const context = attempt.context;
    attempt.context = undefined;
    if (context) void context.close().catch(() => undefined);
    const claim = attempt.claim;
    attempt.claim = undefined;
    claim?.release();
  }

  private closeTransport(attempt: Attempt): void {
    if (attempt.link) attempt.link.close();
    else attempt.transport?.close();
    attempt.transport = undefined;
  }
}
