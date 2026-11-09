import { Language } from '@pi-kit/i18n';
import { computed, inject, type Signal } from '@angular/core';
import type { CopilotChatAudioRecorder } from '@copilotkit/angular';
import { patchState, signalStore, withComputed, withHooks, withMethods, withProps, withState } from '@ngrx/signals';
import { rxMethod } from '@ngrx/signals/rxjs-interop';
import {
  ApiClient,
  errorMessage,
  transcribeAbort,
  transcribeChunk,
  transcribeDownload,
  transcribeEnd,
  transcribeEvents,
  transcribeRecording,
  transcribeRemove,
  transcribeStartLive,
  transcribeStatus,
  unwrap,
} from '@pi-kit/api';
import {
  MIN_SPEECH_MS,
  type VoicePhase,
  encodeWav16,
  floatToPcm16Bytes,
  pushToTalk,
  releasesCombo,
  voiceHint,
} from '@pi-kit/chat/util';
import { DialogStore, IS_MAC, ToastStore, UiStore, ViewPrefs, withPersistence } from '@pi-kit/data-access';
import {
  SPEECH_LANGUAGES,
  type SpeechLanguage,
  type TranscribeLanguage,
  type TranscribeStatus,
  TranscribeStreamEventSchema,
  type TranscriptSoFar,
  type VoiceSurfaceCaptureClaim,
  emptyTranscript,
  mergePartial,
  transcriptText,
} from '@pi-kit/protocol';
import { eventMatches, formatCombo } from '@pi-kit/ui';
import { fromEvent, merge, tap } from 'rxjs';
import { ChatStore } from './chat.store';

import { type PcmTap, VoiceCapture } from './voice-capture';
import { VoiceSurfaceCapture } from './voice-chat/voice-surface-capture';
import { bounded, VoiceDeadline } from './voice-chat/voice-control-requests';
import { VOICE_POLICY } from './voice-policy';

export type PttMode = 'hold' | 'toggle';
const dictationAbortMs = 5000;

interface DictationRecorderHost {
  readonly recorderWanted: Signal<boolean>;
  attachRecorder(recorder: CopilotChatAudioRecorder | undefined): void;
  detach(): void;
  retireRecorder(recorder: CopilotChatAudioRecorder): void;
  waitForUnmount(signal: AbortSignal): Promise<void> | undefined;
}

interface DictationAttempt {
  readonly claim: VoiceSurfaceCaptureClaim;
  readonly controller: AbortController;
  readonly host: DictationRecorderHost;
}

interface VoiceState {
  // ---- the user's choices (pi-kit's database, Settings › Voice)
  language: TranscribeLanguage;
  pttMode: PttMode;
  sendWhenDone: boolean;
  /** Send the speech to Whistle while it is being said and show the words in the hint row. */
  live: boolean;
  // ---- what is happening
  phase: VoicePhase;
  /** The recording was started with the push-to-talk key (the hint says "Release ⌥Space"), not with the button. */
  byKey: boolean;
  /** The words so far of a live recording. */
  partial: string;
  error: string | undefined;
  /** The well puts `copilot-chat-input` in transcribe mode only while a recording is wanted: CopilotKit's recorder then replaces the editor
   *  and its waveform canvas redraws every frame. */
  recorderWanted: boolean;
  // ---- the engine and the model, as the backend says
  status: TranscribeStatus | undefined;
  statusError: string | undefined;
  /** "Download Whistle" was clicked and the request has not answered yet. */
  requesting: boolean;
}

/** The choices of Settings › Voice. */
export type VoicePrefs = Pick<VoiceState, 'language' | 'pttMode' | 'sendWhenDone' | 'live'>;

const DEFAULTS: VoicePrefs = { language: 'auto', pttMode: 'hold', sendWhenDone: false, live: true };
const KEYS = {
  language: 'voice.language',
  pttMode: 'voice.pttMode',
  sendWhenDone: 'voice.sendWhenDone',
  live: 'voice.live',
};

const isLanguage = (v: unknown): v is TranscribeLanguage =>
  v === 'auto' || (SPEECH_LANGUAGES as readonly unknown[]).includes(v);

function sanitize(saved: Record<string, unknown>): Partial<VoiceState> {
  const out: Partial<VoiceState> = {};
  if (isLanguage(saved['language'])) out.language = saved['language'];
  if (saved['pttMode'] === 'hold' || saved['pttMode'] === 'toggle') out.pttMode = saved['pttMode'];
  if (typeof saved['sendWhenDone'] === 'boolean') out.sendWhenDone = saved['sendWhenDone'];
  if (typeof saved['live'] === 'boolean') out.live = saved['live'];
  return out;
}

/**
 * Voice input: the microphone button and the push-to-talk key start and finish a recording through CopilotKit's
 * `CopilotChatAudioRecorder` (the input's transcribe mode mounts it in place of the editor while a recording is wanted), the audio goes to the backend's Whistle, and the transcript is
 * inserted at the caret of the composer (and sent only when "send when done" is on). With "live" on (the default) the speech is also tapped as
 * 16 kHz PCM and sent a second at a time, so the words appear while the user speaks and the rest is ready the moment they stop; if the live route
 * is unavailable the recorder's blob is converted to WAV and uploaded instead. The store also holds the engine status for Settings › Voice.
 */
export const VoiceStore = signalStore(
  { providedIn: 'root' },
  withState<VoiceState>({
    ...DEFAULTS,
    phase: 'idle',
    byKey: false,
    partial: '',
    error: undefined,
    recorderWanted: false,
    status: undefined,
    statusError: undefined,
    requesting: false,
  }),
  withProps(() => ({ _policy: inject(VOICE_POLICY) })),
  // No first-paint copy in localStorage: the store is created while the toolbar renders, and a trait that patches state in `onInit` would write
  // a signal during a render (NG0600). The choices come from the backend a moment later; nothing in the first paint depends on them.
  withPersistence<VoiceState>({
    remote: {
      keys: KEYS,
      parse: (saved) =>
        sanitize({
          language: saved[KEYS.language],
          pttMode: saved[KEYS.pttMode],
          sendWhenDone: saved[KEYS.sendWhenDone],
          live: saved[KEYS.live],
        }),
    },
  }),
  withComputed((store) => {
    const translate = inject(Language).t;
    const prefs = inject(ViewPrefs);
    const combo = computed(() => prefs.combos()['push-to-talk'] ?? 'alt+space');
    const isMac = inject(IS_MAC);
    const keyLabel = computed(() => formatCombo(combo(), isMac));
    return {
      combo,
      /** The push-to-talk key as drawn (`⌥Space`). */
      keyLabel,
      /** A recording is wanted, running or being transcribed: the mic button shows it, the key does not start another. */
      active: computed(
        () => store.phase() === 'starting' || store.phase() === 'listening' || store.phase() === 'transcribing',
      ),
      listening: computed(() => store.phase() === 'listening'),
      modelReady: computed(() => store.status()?.model.state === 'ready'),
      /** The hint row's sentence. */
      hint: computed(() => {
        const model = store.status()?.model;
        const percent =
          model?.state === 'downloading' && model.bytes
            ? Math.min(100, Math.round(((model.receivedBytes ?? 0) / model.bytes) * 100))
            : undefined;
        return voiceHint(translate, store.phase(), {
          key: keyLabel(),
          mode: store.pttMode(),
          byKey: store.byKey(),
          partial: store.partial(),
          error: store.error() ?? (model?.state === 'error' ? model.error : undefined),
          ...(percent !== undefined ? { downloadPercent: percent } : {}),
          ...(model ? { modelMb: Math.max(1, Math.round(model.bytes / 1_000_000)) } : {}),
        });
      }),
      /** 0 to 100 while the model downloads. */
      downloadPercent: computed(() => {
        const model = store.status()?.model;
        return model?.state === 'downloading' && model.bytes
          ? Math.min(100, Math.round(((model.receivedBytes ?? 0) / model.bytes) * 100))
          : undefined;
      }),
      forcedLanguage: computed<SpeechLanguage | undefined>(() =>
        store.language() === 'auto' ? undefined : (store.language() as SpeechLanguage),
      ),
    };
  }),
  withMethods((store) => {
    const translate = inject(Language).t;
    const api = inject(ApiClient);
    const chat = inject(ChatStore);
    const ui = inject(UiStore);
    const dialogs = inject(DialogStore);
    const toasts = inject(ToastStore);
    const capture = inject(VoiceCapture);
    const surfaceCapture = inject(VoiceSurfaceCapture);

    /** Everything that is not state: the recorder, the live session, the timers. */
    const run = {
      host: undefined as DictationRecorderHost | undefined,
      recorder: undefined as CopilotChatAudioRecorder | undefined,
      attempt: undefined as DictationAttempt | undefined,
      /** What the recorder's `error` output said since it was mounted (CopilotKit's own start() may fail before the store looks). */
      recorderError: undefined as Error | undefined,
      recorderErrors: undefined as { unsubscribe(): void } | undefined,
      provideRecorder: undefined as ((r: CopilotChatAudioRecorder) => void) | undefined,
      startedAt: 0,
      stopRequested: false,
      pttDown: undefined as { code: string; key: string } | undefined,
      liveId: undefined as string | undefined,
      liveFailed: undefined as string | undefined,
      tap: undefined as Pick<PcmTap, 'stop'> | undefined,
      sends: Promise.resolve(),
      transcript: emptyTranscript() as TranscriptSoFar,
      watch: undefined as AbortController | undefined,
      errorTimer: undefined as ReturnType<typeof setTimeout> | undefined,
      poll: undefined as ReturnType<typeof setTimeout> | undefined,
    };

    // ---- engine status, download

    /** Takes the backend's status in; polls while the model downloads, and ends the first-use prompt when it is there. */
    function takeStatus(status: TranscribeStatus): void {
      patchState(store, { status, statusError: undefined });
      clearTimeout(run.poll);
      if (status.model.state === 'downloading')
        run.poll = setTimeout(() => void loadStatus(), store._policy.statusPollMs);
      else if (store.phase() === 'setup' && status.model.state === 'ready') {
        patchState(store, { phase: 'idle', error: undefined });
        toasts.show(
          'info',
          translate('chat.voiceStore.whistleIsReadyAndSpeak', {
            value1:
              store.pttMode() === 'hold'
                ? translate('chat.voiceStore.hold', { value1: store.keyLabel() })
                : translate('chat.voiceStore.press', { value1: store.keyLabel() }),
          }),
        );
      }
    }

    async function loadStatus(): Promise<void> {
      try {
        takeStatus(await unwrap(transcribeStatus({ client: api.client })));
      } catch (error) {
        patchState(store, { statusError: errorMessage(error) });
      }
    }

    async function download(): Promise<void> {
      patchState(store, { requesting: true });
      try {
        takeStatus(await unwrap(transcribeDownload({ client: api.client, body: { accept: true } })));
      } catch (error) {
        patchState(store, { statusError: errorMessage(error) });
      } finally {
        patchState(store, { requesting: false });
      }
    }

    async function removeModel(): Promise<void> {
      try {
        patchState(store, { status: await unwrap(transcribeRemove({ client: api.client })), statusError: undefined });
      } catch (error) {
        patchState(store, { statusError: errorMessage(error) });
      }
    }

    // ---- a recording

    function fail(error: unknown): void {
      clearTimeout(run.errorTimer);
      patchState(store, { phase: 'error', error: friendly(error), recorderWanted: false, partial: '' });
      run.errorTimer = setTimeout(() => {
        if (store.phase() === 'error') patchState(store, { phase: 'idle', error: undefined });
      }, store._policy.errorMs);
    }

    function current(attempt: DictationAttempt): boolean {
      return run.attempt === attempt && !attempt.controller.signal.aborted;
    }

    function release(attempt: DictationAttempt): void {
      if (run.attempt !== attempt) return;
      run.attempt = undefined;
      run.pttDown = undefined;
      attempt.controller.abort();
      attempt.claim.release();
    }

    function finish(attempt: DictationAttempt): void {
      if (run.attempt !== attempt) return;
      const recorder = forgetRecorder();
      if (recorder) attempt.host.retireRecorder(recorder);
      patchState(store, { phase: 'idle', recorderWanted: false, partial: '', byKey: false });
      release(attempt);
    }

    function friendly(error: unknown): string {
      const text = errorMessage(error);
      if (/permission denied|NotAllowed/i.test(text))
        return translate('chat.voiceStore.microphoneAccessWasDeniedAllowItFor');
      if (/No microphone|NotFound/i.test(text)) return translate('chat.voiceStore.noMicrophoneWasFound');
      return text;
    }

    function forgetRecorder(): CopilotChatAudioRecorder | undefined {
      const recorder = run.recorder;
      run.recorderErrors?.unsubscribe();
      run.recorderErrors = undefined;
      run.recorder = undefined;
      run.recorderError = undefined;
      return recorder;
    }

    /** Bind the root attempt to the whole composer, including permission before the recorder exists. */
    function connectRecorderHost(): Pick<DictationRecorderHost, 'recorderWanted' | 'attachRecorder' | 'detach'> {
      run.host?.detach();
      const retired = new WeakSet<CopilotChatAudioRecorder>();
      let mounted: CopilotChatAudioRecorder | undefined;
      let unmount: { observed: Promise<void>; resolve(): void } | undefined;
      const host: DictationRecorderHost = {
        recorderWanted: computed(() => store.recorderWanted() && run.attempt?.host === host),
        attachRecorder(recorder) {
          if (run.host !== host || (recorder && retired.has(recorder))) return;
          mounted = recorder;
          if (!recorder) {
            const previous = unmount;
            unmount = undefined;
            previous?.resolve();
          }
          const attempt = run.attempt;
          if (recorder === run.recorder) return;
          if (run.recorder && attempt?.host === host && host.recorderWanted() && store.phase() !== 'transcribing') {
            retireAttempt(attempt);
          }
          if (
            recorder &&
            attempt?.host === host &&
            current(attempt) &&
            host.recorderWanted() &&
            store.phase() !== 'transcribing'
          )
            bindRecorder(recorder);
          else if (recorder) host.retireRecorder(recorder);
        },
        detach() {
          if (run.host !== host) return;
          run.host = undefined;
          const attempt = run.attempt;
          if (attempt?.host === host) retireAttempt(attempt);
        },
        retireRecorder(recorder) {
          retired.add(recorder);
          // Keep recorder mode off until the host sees its old child unmount. A rapid restart can
          // otherwise coalesce the mode changes and leave the permanently disposed child mounted.
          if (mounted === recorder && !unmount) {
            let resolve!: () => void;
            const observed = new Promise<void>((complete) => {
              resolve = complete;
            });
            unmount = { observed, resolve };
          }
          recorder.dispose();
        },
        waitForUnmount(signal) {
          const previous = unmount;
          return previous && bounded(() => previous.observed, store._policy.readyWaitMs, signal);
        },
      };
      run.host = host;
      return host;
    }

    function bindRecorder(recorder: CopilotChatAudioRecorder): void {
      forgetRecorder();
      run.recorder = recorder;
      // Listen from the first moment: the reason (permission denied, no microphone) comes out of the recorder's `error` output, and
      // CopilotKit's input starts the recorder as soon as it is mounted, so the failure can be out before the store asks.
      run.recorderErrors = recorder.error.subscribe((error) => {
        if (run.recorder !== recorder) return;
        run.recorderError = error;
      });
      run.provideRecorder?.(recorder);
    }

    /** Resolves once the recorder has its stream; rejects when it gave up (permission denied, no microphone) or nothing happened in time. */
    function recording(recorder: CopilotChatAudioRecorder, signal: AbortSignal): Promise<void> {
      return new Promise((resolve, reject) => {
        const started = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (error?: Error) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          if (error) reject(error);
          else resolve();
        };
        const abort = () => done(signal.reason);
        const look = (): void => {
          if (run.recorderError) return done(run.recorderError);
          if (recorder.getState() === 'recording') return done();
          if (Date.now() - started > store._policy.readyWaitMs)
            return done(new Error(translate('chat.voiceStore.theMicrophoneDidNotStart')));
          timer = setTimeout(look, 25);
        };
        signal.addEventListener('abort', abort, { once: true });
        look();
      });
    }

    function recorderReady(signal: AbortSignal): Promise<CopilotChatAudioRecorder> {
      if (run.recorder) return Promise.resolve(run.recorder);
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          run.provideRecorder = undefined;
        };
        const abort = () => {
          cleanup();
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(translate('chat.voiceStore.theRecorderDidNotStart')));
        }, store._policy.readyWaitMs);
        signal.addEventListener('abort', abort, { once: true });
        run.provideRecorder = (recorder) => {
          cleanup();
          resolve(recorder);
        };
      });
    }

    async function openLive(attempt: DictationAttempt): Promise<void> {
      run.liveId = undefined;
      run.liveFailed = undefined;
      run.transcript = emptyTranscript();
      try {
        const id = await unwrap(
          transcribeStartLive({ client: api.client, query: { language: store.forcedLanguage() }, signal: undefined }),
        ).then(({ id }) => id);
        if (!current(attempt)) {
          abortLive(id);
          return;
        }
        const watch = new AbortController();
        run.liveId = id;
        run.watch = watch;
        run.sends = Promise.resolve();
        void (async () => {
          const { stream } = await transcribeEvents({
            client: api.client,
            path: { id },
            signal: watch.signal,
            sseMaxRetryAttempts: 1,
          });
          for await (const data of stream) {
            if (!current(attempt) || run.liveId !== id) break;
            const parsed = TranscribeStreamEventSchema.safeParse(data);
            if (!parsed.success) continue;
            const event = parsed.data;

            if (event.type === 'partial') {
              run.transcript = mergePartial(run.transcript, event);
              if (store.recorderWanted()) patchState(store, { partial: transcriptText(run.transcript) });
            } else if (event.type === 'error') run.liveFailed = event.message;
          }
        })().catch(() => undefined);
        const tap = await capture.openTap((chunk) => {
          if (!current(attempt) || run.liveId !== id) return;
          // One request at a time, in order: the engine reads the chunks as a stream.
          run.sends = run.sends
            .then(() => {
              if (!current(attempt) || run.liveId !== id) return;
              return unwrap(
                transcribeChunk({
                  client: api.client,
                  path: { id },
                  signal: attempt.controller.signal,
                  body: new Blob([new Uint8Array(floatToPcm16Bytes(chunk))], { type: 'application/octet-stream' }),
                }),
              );
            })
            .catch((error) => {
              if (current(attempt) && run.liveId === id) run.liveFailed ??= errorMessage(error);
            });
        }, attempt.controller.signal);
        if (current(attempt) && run.liveId === id) run.tap = tap;
        else await tap.stop();
      } catch (error) {
        if (!current(attempt)) return;
        // Live is a nicety: the recorder's own recording is uploaded when the user is done.
        run.liveFailed = errorMessage(error);
        await dropLive();
      }
    }

    function abortLive(id: string): void {
      // This exact server session has its own cleanup deadline and cannot hold the local capture claim.
      // If the request cannot reach the server, the server's idle expiry still retires it.
      void bounded(
        (signal) => unwrap(transcribeAbort({ client: api.client, path: { id }, signal })),
        dictationAbortMs,
      ).catch(() => undefined);
    }

    function dropLive(): Promise<void> {
      const id = run.liveId;
      const tap = run.tap;
      const watch = run.watch;
      run.liveId = undefined;
      run.watch = undefined;
      run.tap = undefined;
      run.sends = Promise.resolve();
      watch?.abort();
      if (id) abortLive(id);
      return tap?.stop() ?? Promise.resolve();
    }

    function retireAttempt(attempt: DictationAttempt, failure?: { error: unknown }): void {
      if (run.attempt !== attempt) return;
      const recorder = forgetRecorder();
      // Aborting the tap stops its tracks immediately. The context may finish closing separately.
      attempt.controller.abort();
      void dropLive().catch(() => console.warn('Dictation audio cleanup failed.'));
      try {
        if (recorder) attempt.host.retireRecorder(recorder);
      } catch (error) {
        failure ??= { error };
      }
      if (failure) {
        fail(failure.error);
        release(attempt);
      } else {
        finish(attempt);
      }
    }

    async function start(byKey: boolean): Promise<void> {
      const host = run.host;
      if (!host || run.attempt || store.active() || !chat.threadId()) return;
      const claim = surfaceCapture.acquire('dictation');
      if (!claim) {
        run.pttDown = undefined;
        toasts.show('info', translate('chat.voiceConversation.endVoiceChatFirst'));
        return;
      }
      const attempt = (run.attempt = { claim, controller: new AbortController(), host });
      const { signal } = attempt.controller;
      clearTimeout(run.errorTimer);
      run.stopRequested = false;
      // "Starting" from the first instant: a key let go while the status is still being asked for must still end the recording.
      patchState(store, { error: undefined, partial: '', byKey, phase: 'starting' });
      if (!store.status()) await loadStatus();
      if (!current(attempt)) return;
      if (store.status()?.model.state !== 'ready') {
        // The first use: ask before anything is downloaded. The hint row has the button.
        patchState(store, { phase: 'setup', recorderWanted: false });
        if (store.status()?.model.state === 'downloading')
          run.poll = setTimeout(() => void loadStatus(), store._policy.statusPollMs);
        release(attempt);
        return;
      }
      try {
        const access = await window.piKit?.requestMicrophone?.();
        if (!current(attempt)) return;
        if (access && !access.granted)
          throw new Error(access.message ?? translate('chat.voiceStore.microphoneAccessIsOffForPiKit'));
        const unmount = host.waitForUnmount(signal);
        if (unmount) await unmount;
        if (!current(attempt)) return;
        patchState(store, { recorderWanted: true });
        const recorder = await recorderReady(signal);
        if (!current(attempt)) return;
        // CopilotKit's input starts the recorder itself when its mode flips to transcribe; this start() then returns at once while that
        // one is still asking for the microphone, so wait until the recorder says it is recording (stop() rejects before that).
        await recorder.start();
        if (!current(attempt)) return;
        await recording(recorder, signal);
        if (!current(attempt)) return;
        run.startedAt = Date.now();
        if (store.live()) await openLive(attempt);
        if (!current(attempt)) return;
        patchState(store, { phase: 'listening' });
        // The key was let go (or the button pressed again) while the microphone was starting.
        if (run.stopRequested) await stop();
      } catch (error) {
        if (current(attempt)) {
          retireAttempt(attempt, {
            error:
              error instanceof VoiceDeadline ? new Error(translate('chat.voiceStore.theRecorderDidNotStart')) : error,
          });
        }
      }
    }

    /** The "Download Whistle (17 MB)" button of the first-use prompt, and of Settings › Voice: the one place a download starts. */
    async function acceptDownload(): Promise<void> {
      await download();
      if (store.phase() === 'setup' && store.status()?.model.state === 'error')
        patchState(store, { error: store.status()?.model.error });
    }

    function dismissSetup(): void {
      if (store.phase() === 'setup') patchState(store, { phase: 'idle', error: undefined });
    }

    /** Finishes the recording: the transcript goes into the composer. */
    async function stop(): Promise<void> {
      const attempt = run.attempt;
      if (!attempt || !current(attempt)) return;
      if (store.phase() === 'starting') {
        run.stopRequested = true;
        return;
      }
      if (store.phase() !== 'listening') return;
      const spoke = Date.now() - run.startedAt;
      patchState(store, { phase: 'transcribing' });
      try {
        const recorder = run.recorder;
        if (!recorder) throw new Error(translate('chat.voiceStore.theRecorderIsGone'));
        const blob = await recorder.stop();
        if (!current(attempt)) return;
        if (spoke < MIN_SPEECH_MS) {
          await dropLive();
          if (!current(attempt)) return;
          finish(attempt);
          toasts.show(
            'info',
            store.pttMode() === 'hold'
              ? translate('chat.voiceStore.holdWhileYouSpeak', { value1: store.keyLabel() })
              : translate('chat.voiceStore.thatWasTooShortToHear'),
          );
          return;
        }
        let text: string;
        const id = run.liveId;
        if (id && !run.liveFailed) {
          const tap = run.tap;
          run.tap = undefined;
          await tap?.stop();
          if (!current(attempt)) return;
          await run.sends;
          if (!current(attempt)) return;
          text = run.liveFailed
            ? await uploaded(blob, attempt)
            : (await unwrap(transcribeEnd({ client: api.client, path: { id }, signal: attempt.controller.signal })))
                .text;
          if (!current(attempt)) return;
          run.liveId = undefined;
          run.watch?.abort();
          run.watch = undefined;
        } else {
          text = await uploaded(blob, attempt);
        }
        if (!current(attempt)) return;
        finish(attempt);
        await deliver(text);
      } catch (error) {
        if (current(attempt)) retireAttempt(attempt, { error });
      }
    }

    /** The fallback: the recorder's blob, decoded by the browser, as a WAV. */
    async function uploaded(blob: Blob, attempt: DictationAttempt): Promise<string> {
      await dropLive();
      if (!current(attempt)) return '';
      const { samples, sampleRate } = await capture.decode(blob);
      if (!current(attempt)) return '';
      return (
        await unwrap(
          transcribeRecording({
            client: api.client,
            body: new Blob([new Uint8Array(encodeWav16(samples, sampleRate))], { type: 'audio/wav' }),
            query: { language: store.forcedLanguage() },
            signal: attempt.controller.signal,
          }),
        )
      ).text;
    }

    async function deliver(text: string): Promise<void> {
      if (!text.trim()) return toasts.show('info', translate('chat.voiceStore.nothingWasHeardTryAgainALittle'));
      chat.insertText(text);
      chat.focusComposer();
      if (store.sendWhenDone()) await chat.submit();
    }

    /** Esc cancels both permission/startup and an ongoing recording. */
    function cancel(): Promise<void> {
      const attempt = run.attempt;
      const phase = store.phase();
      if (attempt && current(attempt) && (phase === 'starting' || phase === 'listening')) retireAttempt(attempt);
      return Promise.resolve();
    }

    /** The microphone button: start, or finish. */
    async function toggle(): Promise<void> {
      if (store.phase() === 'transcribing') return;
      if (store.phase() === 'starting' || store.phase() === 'listening') return stop();
      return start(false);
    }

    // ---- the push-to-talk key

    /** Voice is for the composer: not behind a dialog, the settings or the command palette, and not in the terminal. */
    const allowed = (event: KeyboardEvent): boolean =>
      !!run.host &&
      !!chat.threadId() &&
      !ui.settings() &&
      !ui.palette() &&
      !dialogs.current() &&
      !(event.target as HTMLElement | null)?.closest?.('.xterm');

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && (store.phase() === 'starting' || store.phase() === 'listening'))
        return void cancel();
      if (!eventMatches(store.combo(), event) || !allowed(event)) return;
      // ⌥Space would type a no-break space into the textarea.
      event.preventDefault();
      const action = pushToTalk(
        store.pttMode(),
        { recording: store.phase() === 'starting' || store.phase() === 'listening' },
        'down',
        event.repeat,
      );
      if (action === 'start') {
        run.pttDown = { code: event.code, key: event.key };
        void start(true);
      } else if (action === 'stop') void stop();
    }

    function onKeyUp(event: KeyboardEvent): void {
      if (!run.pttDown || store.pttMode() !== 'hold' || !releasesCombo(store.combo(), run.pttDown, event)) return;
      run.pttDown = undefined;
      if (
        pushToTalk('hold', { recording: store.phase() === 'starting' || store.phase() === 'listening' }, 'up') ===
        'stop'
      )
        void stop();
    }

    function onBlur(): void {
      if (!run.pttDown) return;
      run.pttDown = undefined;
      if (
        pushToTalk('hold', { recording: store.phase() === 'starting' || store.phase() === 'listening' }, 'blur') ===
        'stop'
      )
        void stop();
    }

    const bindKeys = rxMethod<Event>(
      tap((event) => {
        if (event.type === 'keydown') onKeyDown(event as KeyboardEvent);
        else if (event.type === 'keyup') onKeyUp(event as KeyboardEvent);
        else onBlur();
      }),
    );

    return {
      loadStatus,
      download,
      acceptDownload,
      dismissSetup,
      removeModel,
      connectRecorderHost,
      start,
      stop,
      cancel,
      toggle,
      /** Changes a choice of Settings › Voice; resolves to whether the backend saved it. */
      set<K extends keyof VoicePrefs>(key: K, value: VoicePrefs[K]): Promise<boolean> {
        return store.persist({ [key]: value } as Partial<VoiceState>);
      },
      _bindKeys: () =>
        bindKeys(merge(fromEvent(document, 'keydown'), fromEvent(document, 'keyup'), fromEvent(window, 'blur'))),
      _destroyCapture() {
        run.host?.detach();
        clearTimeout(run.poll);
        clearTimeout(run.errorTimer);
      },
    };
  }),
  withHooks({
    onInit(store) {
      void store.loadPersisted();
      store._bindKeys();
    },
    onDestroy(store) {
      store._destroyCapture();
    },
  }),
);
export type VoiceStore = InstanceType<typeof VoiceStore>;
