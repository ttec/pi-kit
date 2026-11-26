import { computed, inject } from '@angular/core';
import {
  patchState,
  signalStoreFeature,
  type,
  type SignalStoreFeatureType,
  withComputed,
  withMethods,
  withState,
} from '@ngrx/signals';
import { Language } from '@pi-kit/i18n';
import {
  VoicePluginPolicyInputSchema,
  VoiceSubmitTextParamsSchema,
  type HistoryPage,
  type SessionRef,
  type SessionStatusView,
  type VoiceChatRef,
  type VoicePluginPolicy,
  type VoiceSubmitTextResult,
} from '@pi-kit/protocol';
import type { BrowserVoiceAudioState } from './audio/voice-audio-adapter';
import {
  VoiceConversationAudio,
  VoiceConversationControl,
  VoiceConversationHistory,
  type SavedVoiceConversation,
  type VoiceConversationObservation,
} from './voice-conversation-ports';
import {
  bounded,
  endMs,
  endOnServer,
  heartbeatMs,
  heartbeatTimeoutMs,
  pause,
  sameSession,
  sameVoiceChat,
  startMs,
  VoiceDeadline,
} from './voice-control-requests';
import { voiceInactivity } from './voice-inactivity';
import {
  storedLiveTranscript,
  updateLiveTranscript,
  type LiveTranscriptEvent,
  type LiveVoiceTranscript,
} from './live-voice-transcript';
import {
  VoiceSurfaceCapture,
  type LiveVoiceCaptureReservation,
  type VoiceAudioCaptureScope,
} from './voice-surface-capture';
import { withSavedVoiceView } from './with-saved-voice-view';

type Start = Parameters<VoiceConversationControl['start']>[0];
type End = Parameters<VoiceConversationControl['end']>[1];
type Text = Parameters<VoiceConversationControl['submit']>[1];
type Audio = ReturnType<VoiceConversationAudio['create']>;
type Issue =
  | 'captureBusy'
  | 'startFailed'
  | 'startTimedOut'
  | 'cancelled'
  | 'takeoverDeclined'
  | 'takeoverExpired'
  | 'ownerLost'
  | 'connectionLost'
  | 'endFailed'
  | 'endTimedOut'
  | 'audioFailed';

interface ActiveConversation {
  session: SessionRef;
  history?: HistoryPage;
  target?: SavedVoiceConversation['target'];
}

interface PendingInput extends Text {
  state: 'sending' | 'unknown' | 'rejected' | 'stored' | 'applied';
  receipt?: Pick<VoiceSubmitTextResult, 'messageId' | 'historySeq'>;
}

interface ConversationState {
  phase: 'idle' | 'starting' | 'takeover' | 'connected' | 'ending';
  pendingChat: VoiceChatRef | undefined;
  active: ActiveConversation | undefined;
  lastStartedChat: VoiceChatRef | undefined;
  micMuted: boolean;
  playbackMuted: boolean;
  issue: Issue | undefined;
  takeoverExpiresAt: number | undefined;
  audioState: BrowserVoiceAudioState;
  liveTranscript: LiveVoiceTranscript | undefined;
  countdownSeconds: number | undefined;
  pendingInput: PendingInput | undefined;
  reconcilingStart: boolean;
}

interface StartAttempt {
  params: Start;
  lifetime: AbortController;
  saved?: SavedVoiceConversation;
  challenge?: { token: string; expiresAt: number };
  challengeTimer?: ReturnType<typeof setTimeout>;
  retired?: boolean;
  reserved?: boolean;
  reconciliationStarted?: boolean;
  cleanupSent?: boolean;
}

interface Conversation {
  session: SessionRef;
  statusRevision: number;
  policy: VoicePluginPolicy;
  lifetime: AbortController;
  audio?: Audio;
  audioCapture?: VoiceAudioCaptureScope;
  audioWasActive: boolean;
  readyCueHandled: boolean;
  audioFailures: number;
  audioHealthySince?: number;
  audioFault?: BrowserVoiceAudioState;
  audioRetry?: ReturnType<typeof setTimeout>;
  audioReconnect?: Promise<void>;
  unsubscribe?: () => void;
  heartbeatSeq: number;
  lastEventSeq: number;
  lastCaptionSeq: number;
  heartbeat?: ReturnType<typeof setTimeout>;
  inactivity?: ReturnType<typeof setTimeout>;
  activityAt?: number;
  pausedAt?: number;
  history?: AbortController;
  ending?: Promise<boolean>;
  inputSending?: Text;
  acceptedInputs: Set<string>;
}

const flushMs = 2000;
const audioRetryDelays = [500, 1000, 2000] as const;
// Admission precedes the adapter's missing-frames watchdog. Briefly reopening
// the lane should not replenish the retry budget.
const stableAudioMs = 15_000;

export function withVoiceConversation<_>() {
  return signalStoreFeature(
    type<SignalStoreFeatureType<typeof withSavedVoiceView>>(),
    withState<ConversationState>({
      phase: 'idle',
      pendingChat: undefined,
      active: undefined,
      lastStartedChat: undefined,
      micMuted: false,
      playbackMuted: false,
      issue: undefined,
      takeoverExpiresAt: undefined,
      audioState: { phase: 'idle' },
      liveTranscript: undefined,
      countdownSeconds: undefined,
      pendingInput: undefined,
      reconcilingStart: false,
    }),
    withComputed((store) => {
      const translate = inject(Language).t;
      return {
        selectedLiveTranscript: computed(() => {
          const selected = store.savedView()?.ref;
          const transcript = store.liveTranscript();
          return selected && transcript && sameVoiceChat(selected, transcript.session.voiceChatRef)
            ? transcript
            : undefined;
        }),
        canSendText: computed(
          () =>
            store.phase() === 'connected' &&
            store.pendingInput()?.state !== 'sending' &&
            store.pendingInput()?.state !== 'unknown',
        ),
        captureConflictHint: computed(() =>
          store.issue() === 'captureBusy' ? translate('chat.voiceConversation.finishDictationFirst') : undefined,
        ),
        inactivityPrompt: computed(() => {
          const seconds = store.countdownSeconds();
          return seconds === undefined
            ? undefined
            : {
                question: translate('chat.voiceConversation.inactivityQuestion'),
                keepOpen: translate('chat.voiceConversation.keepOpen', { seconds }),
                endNow: translate('chat.voiceConversation.endNow'),
              };
        }),
      };
    }),
    withMethods((store) => {
      const capturePort = inject(VoiceSurfaceCapture);
      const control = inject(VoiceConversationControl);
      const saved = inject(VoiceConversationHistory);
      const audio = inject(VoiceConversationAudio);
      let reservation: LiveVoiceCaptureReservation | undefined;
      let pending: StartAttempt | undefined;
      let live: Conversation | undefined;
      let stopEndCue: (() => void) | undefined;
      let destroyed = false;
      let reconciliation: AbortController | undefined;

      function releaseIfIdle(): void {
        if (pending || live) return;
        reservation?.release();
        reservation = undefined;
      }

      function retireStart(attempt: StartAttempt, issue?: Issue): void {
        if (pending !== attempt) return;
        pending = undefined;
        attempt.retired = true;
        clearTimeout(attempt.challengeTimer);
        attempt.lifetime.abort();
        patchState(store, {
          pendingChat: undefined,
          takeoverExpiresAt: undefined,
          issue,
          ...(!live ? { phase: 'idle' } : {}),
        });
        releaseIfIdle();
        if (attempt.reserved) reconcileRetiredStart(attempt);
      }

      function retireConversation(run: Conversation, issue?: Issue): void {
        if (live !== run) return;
        live = undefined;
        clearTimeout(run.heartbeat);
        clearTimeout(run.inactivity);
        clearTimeout(run.audioRetry);
        run.lifetime.abort();
        run.history?.abort();
        run.unsubscribe?.();
        run.audioCapture?.release();
        run.audio?.close();
        const transcript = store.liveTranscript();
        const stored =
          transcript && sameSession(transcript.session, run.session) ? storedLiveTranscript(transcript) : undefined;
        const retained = stored?.fragments.size ? stored : undefined;
        patchState(store, {
          active: undefined,
          audioState: { phase: 'idle' },
          liveTranscript: destroyed ? undefined : retained,
          countdownSeconds: undefined,
          pendingInput: undefined,
          phase: pending ? 'starting' : 'idle',
          issue: issue ?? store.issue(),
        });
        releaseIfIdle();
        if (!destroyed) {
          const retireTranscript = () => {
            if (retained && store.liveTranscript() === retained)
              patchState(store, { liveTranscript: { ...retained, retired: true } });
          };
          void store._refreshSavedVoiceView(run.session.voiceChatRef).then(retireTranscript, retireTranscript);
        }
      }

      function updateInactivity(run: Conversation): boolean {
        if (live !== run) return false;
        clearTimeout(run.inactivity);
        if (
          run.policy.inactivityDisabled ||
          run.ending ||
          run.activityAt === undefined ||
          run.pausedAt !== undefined ||
          store.phase() !== 'connected'
        ) {
          patchState(store, { countdownSeconds: undefined });
          return false;
        }
        const window = voiceInactivity(run.policy, run.activityAt, performance.now());
        if (window.expired) {
          void finish(run, 'inactivity');
          return true;
        }
        patchState(store, { countdownSeconds: 'seconds' in window ? window.seconds : undefined });
        run.inactivity = setTimeout(() => {
          if (live === run) updateInactivity(run);
        }, window.wait);
        return false;
      }

      function noteActivity(run: Conversation): void {
        if (live !== run || store.phase() !== 'connected' || updateInactivity(run)) return;
        run.activityAt = performance.now();
        if (!run.audioWasActive || run.pausedAt !== undefined) run.pausedAt = run.activityAt;
        updateInactivity(run);
      }

      function scheduleAudioRetry(run: Conversation): void {
        if (live !== run || store.phase() !== 'connected' || !run.audioFault || run.audioReconnect) return;
        const delay = audioRetryDelays[run.audioFailures];
        if (delay === undefined) {
          if (run.audioWasActive) patchState(store, { audioState: run.audioFault });
          else void finish(run, 'failure', 'audioFailed');
          return;
        }
        patchState(store, { audioState: { ...run.audioFault, phase: 'reconnecting' } });
        run.audioRetry ??= setTimeout(() => {
          run.audioRetry = undefined;
          run.audioFailures++;
          void reconnectAudio(run);
        }, delay);
      }

      function reconnectAudio(run: Conversation): Promise<void> | undefined {
        const adapter = run.audio;
        if (live !== run || store.phase() !== 'connected' || !adapter || !run.audioFault) return;
        run.audioReconnect ??= Promise.resolve()
          .then(() => {
            if (live === run && store.phase() === 'connected') return adapter.reconnect();
            return undefined;
          })
          .catch(() => {
            if (live === run && store.phase() === 'connected') {
              takeAudioState(run, { phase: 'reconnect-required', issue: 'connection-lost' });
            }
          })
          .finally(() => {
            run.audioReconnect = undefined;
            scheduleAudioRetry(run);
          });
        patchState(store, { audioState: { phase: 'reconnecting' } });
        return run.audioReconnect;
      }

      function takeAudioState(run: Conversation, state: BrowserVoiceAudioState): void {
        if (live !== run || store.phase() !== 'connected') return;
        const now = performance.now();
        const healthy = state.phase === 'active' && state.issue === undefined;
        if (healthy) {
          run.audioHealthySince ??= now;
          clearTimeout(run.audioRetry);
          run.audioRetry = undefined;
          run.audioFault = undefined;
        } else {
          if (run.audioHealthySince !== undefined && now - run.audioHealthySince >= stableAudioMs) {
            run.audioFailures = 0;
          }
          run.audioHealthySince = undefined;
        }
        if (state.phase === 'reconnect-required') {
          run.readyCueHandled = true;
          run.audioFault = state;
          scheduleAudioRetry(run);
        } else {
          patchState(store, { audioState: state });
        }
        if (healthy) {
          if (state.captureReady && !run.readyCueHandled) {
            run.readyCueHandled = true;
            const selected = store.savedView()?.ref;
            if (
              selected &&
              sameVoiceChat(selected, run.session.voiceChatRef) &&
              !store.playbackMuted() &&
              !store.micMuted()
            )
              run.audio?.playCue?.('ready');
          }
          run.audioWasActive = true;
          run.activityAt ??= now;
          if (run.pausedAt !== undefined) run.activityAt += now - run.pausedAt;
          run.pausedAt = undefined;
        } else if (run.activityAt !== undefined) {
          run.pausedAt ??= now;
        }
        updateInactivity(run);
      }

      async function refreshActive(run: Conversation): Promise<void> {
        run.history?.abort();
        const request = (run.history = new AbortController());
        const ref = run.session.voiceChatRef;
        const visit = store.savedView()?.visit;
        try {
          const view = await bounded((signal) => saved.read(ref, signal), startMs, request.signal);
          const active = store.active();
          if (
            live === run &&
            !run.ending &&
            run.history === request &&
            active &&
            view.history.chatRef.type === 'voice' &&
            sameVoiceChat(view.history.chatRef, ref)
          ) {
            patchState(store, { active: { ...active, history: view.history, target: view.target } });
            store._acceptSavedVoiceHistory(ref, view.history, visit, view.captionPresentation);
          }
        } catch {
          // Retain the last confirmed view on a failed refresh.
        }
      }

      function observeTextAcceptance(run: Conversation, inputId: string): void {
        if (live !== run || run.ending || run.acceptedInputs.has(inputId)) return;
        run.acceptedInputs.add(inputId);
        noteActivity(run);
        if (!run.ending) void refreshActive(run);
      }

      function takeObservation(run: Conversation, event: VoiceConversationObservation): void {
        if (live !== run || !sameSession(run.session, event.session)) return;
        if (
          run.ending &&
          event.type !== 'transcriptStored' &&
          !(event.type === 'captionUpdated' && event.payload.phase === 'final')
        )
          return;
        if (event.type === 'activity') {
          noteActivity(run);
          return;
        }
        if (event.type === 'historyChanged') {
          if (event.transcriptAdded) noteActivity(run);
          void refreshActive(run);
          return;
        }
        if (event.type === 'captionUpdated') {
          if (event.seq <= run.lastCaptionSeq) return;
          run.lastCaptionSeq = event.seq;
          const { stored, ...caption } = event.payload;
          takeTranscript(run, { type: 'updated', ...caption }, stored?.messageId);
          if (stored && !run.ending) void refreshActive(run);
          return;
        }
        if (event.seq <= run.lastEventSeq) return;
        run.lastEventSeq = event.seq;
        if (event.type === 'sessionStatus') {
          takeStatus(run, { ...event.payload, session: run.session });
        } else if (event.type === 'sessionEnding') {
          retireConversation(run, 'ownerLost');
        } else if (event.type === 'transcriptStored') {
          takeTranscript(run, { type: 'stored', ...event.payload });
          if (!run.ending) void refreshActive(run);
        } else if (event.type === 'textAccepted') {
          observeTextAcceptance(run, event.payload.inputId);
          if (run.ending) return;
          const input = store.pendingInput();
          if (input?.inputId === event.payload.inputId && input.text === event.payload.text) {
            const { messageId, historySeq } = event.payload;
            patchState(store, {
              pendingInput: {
                ...input,
                state: input.state === 'rejected' ? 'stored' : input.state,
                receipt: { messageId, historySeq },
              },
            });
          }
        }
      }

      function takeTranscript(run: Conversation, event: LiveTranscriptEvent, messageId?: string): void {
        const transcript = store.liveTranscript();
        const previous = transcript && sameSession(transcript.session, run.session) ? transcript.fragments : undefined;
        let fragments = updateLiveTranscript(previous, event);
        if (messageId)
          fragments = updateLiveTranscript(fragments, {
            type: 'stored',
            utteranceId: event.utteranceId,
            revision: event.revision,
            messageId,
          });
        if (fragments !== previous)
          patchState(store, { liveTranscript: { session: run.session, fragments, retired: false } });
      }

      function takeStatus(run: Conversation, status?: SessionStatusView): boolean {
        if (live !== run || run.ending) return false;
        if (!status || !sameSession(run.session, status.session)) {
          retireConversation(run, 'ownerLost');
          return false;
        }
        if (status.statusRevision < run.statusRevision) return false;
        run.statusRevision = status.statusRevision;
        if (status.state === 'ending' || status.state === 'ended' || status.state === 'failed') {
          retireConversation(run, 'ownerLost');
          return false;
        }
        return status.state === 'connected';
      }

      function scheduleHeartbeat(run: Conversation): void {
        run.heartbeat = setTimeout(async () => {
          if (live !== run || run.ending) return;
          try {
            const status = await bounded(
              (signal) => control.heartbeat(run.session, ++run.heartbeatSeq, signal),
              heartbeatTimeoutMs - heartbeatMs,
              run.lifetime.signal,
            );
            if (live !== run || run.ending) return;
            takeStatus(run, status);
            if (live === run) scheduleHeartbeat(run);
          } catch {
            if (live === run && !run.ending) retireConversation(run, 'connectionLost');
          }
        }, heartbeatMs);
      }

      function finish(run: Conversation, reason: End['reason'], issue?: Issue): Promise<boolean> {
        if (live !== run) return Promise.resolve(false);
        if (run.ending) return run.ending;
        const audioPhase = store.audioState().phase;
        patchState(store, { phase: 'ending', countdownSeconds: undefined });
        clearTimeout(run.heartbeat);
        clearTimeout(run.inactivity);
        clearTimeout(run.audioRetry);
        run.history?.abort();
        run.audioCapture?.release();
        if (audioPhase === 'starting' || audioPhase === 'reconnecting' || audioPhase === 'reconnect-required') {
          run.audio?.close();
          run.audio = undefined;
        }
        const params = { endId: crypto.randomUUID(), reason };
        run.ending = Promise.resolve().then(async () => {
          const adapter = run.audio;
          if (reason !== 'failure' && adapter) {
            await bounded(() => adapter.flushCapture(), flushMs, run.lifetime.signal).catch(() => undefined);
          }
          const endCue = reason === 'hangup' && live === run ? adapter?.takeEndCue?.() : undefined;
          run.audio?.close();
          run.audio = undefined;
          if (live !== run) {
            endCue?.(false);
            return false;
          }
          let failure: Issue | undefined;
          try {
            failure = await endOnServer(control, run.session, params, run.lifetime.signal);
          } catch (error) {
            failure = error instanceof VoiceDeadline ? 'endTimedOut' : 'endFailed';
          }
          stopEndCue = endCue?.(!failure && live === run && !store.playbackMuted());
          retireConversation(run, issue ?? failure);
          return failure === undefined;
        });
        return run.ending;
      }

      function cleanupLateStart(
        attempt: StartAttempt,
        reply: Awaited<ReturnType<VoiceConversationControl['start']>>,
      ): void {
        if (
          destroyed ||
          !attempt.retired ||
          !reply.ok ||
          reply.result.startId !== attempt.params.startId ||
          !sameVoiceChat(reply.result.status.session.voiceChatRef, attempt.params.voiceChatRef)
        )
          return;
        if (reply.result.kind === 'reserved') {
          reconcileRetiredStart(attempt);
          return;
        }
        void endRetiredAssignment(attempt, reply.result.status.session);
      }

      async function endRetiredAssignment(attempt: StartAttempt, session: SessionRef): Promise<void> {
        if (attempt.cleanupSent) return;
        attempt.cleanupSent = true;
        await bounded(
          (signal) => control.end(session, { endId: crypto.randomUUID(), reason: 'failure' }, signal),
          heartbeatMs,
        ).catch(() => undefined);
      }

      function reconcileRetiredStart(attempt: StartAttempt): void {
        // A known reservation can be replayed by its original ID. A bare status does not prove ownership.
        if (
          !attempt.params.takeover ||
          attempt.cleanupSent ||
          attempt.reconciliationStarted ||
          reconciliation ||
          pending ||
          live ||
          destroyed
        )
          return;
        attempt.reconciliationStarted = true;
        const tracking = (reconciliation = new AbortController());
        patchState(store, { reconcilingStart: true });
        void bounded(
          async (signal) => {
            const firstDelay = 250;
            let retryDelay = firstDelay;
            while (!signal.aborted && !attempt.cleanupSent && !destroyed) {
              const reply = await bounded(
                (replaySignal) => control.start(attempt.params, replaySignal),
                heartbeatMs,
                signal,
              ).catch(() => undefined);
              signal.throwIfAborted();
              if (reply?.ok === false && reply.error.code !== 'SESSION_STALE') return;
              if (!reply?.ok) {
                await pause(signal, retryDelay);
                retryDelay = Math.min(retryDelay * 2, 2000);
                continue;
              }
              if (
                reply.result.startId !== attempt.params.startId ||
                !sameVoiceChat(attempt.params.voiceChatRef, reply.result.status.session.voiceChatRef)
              )
                return;
              if (reply.result.kind === 'assigned') {
                await endRetiredAssignment(attempt, reply.result.status.session);
                return;
              }
              retryDelay = firstDelay;
              await pause(signal);
            }
          },
          endMs,
          tracking.signal,
        )
          .catch(() => undefined)
          .finally(() => {
            reconciliation = undefined;
            if (!destroyed) patchState(store, { reconcilingStart: false });
          });
      }

      async function establish(
        attempt: StartAttempt,
        status: SessionStatusView,
        view: SavedVoiceConversation,
      ): Promise<void> {
        if (pending !== attempt || !sameVoiceChat(status.session.voiceChatRef, attempt.params.voiceChatRef))
          throw new Error('Unexpected voice session assignment.');
        const run: Conversation = {
          session: status.session,
          statusRevision: status.statusRevision,
          policy: VoicePluginPolicyInputSchema.parse(view.policy ?? {}),
          lifetime: new AbortController(),
          heartbeatSeq: 0,
          acceptedInputs: new Set(),
          lastEventSeq: 0,
          lastCaptionSeq: 0,
          audioWasActive: false,
          readyCueHandled: false,
          audioFailures: 0,
        };
        pending = undefined;
        live = run;
        patchState(store, {
          pendingChat: undefined,
          takeoverExpiresAt: undefined,
          active: { session: run.session, history: view.history, target: view.target },
          liveTranscript: undefined,
        });
        try {
          const deadline = Date.now() + startMs;
          let ready = takeStatus(run, status);
          while (live === run && !run.ending && !ready) {
            if (Date.now() >= deadline) throw new VoiceDeadline();
            await pause(run.lifetime.signal);
            const latest = await bounded(
              (signal) => control.status(run.session.voiceChatRef, signal),
              deadline - Date.now(),
              run.lifetime.signal,
            );
            ready = takeStatus(run, latest);
          }
          if (live !== run || run.ending) return;
          patchState(store, {
            phase: 'connected',
            lastStartedChat: run.session.voiceChatRef,
            audioState: { phase: 'starting' },
          });
          scheduleHeartbeat(run);
          const capture = reservation?.prepareAudio();
          if (!capture) throw new Error('The current conversation has no capture scope.');
          run.audioCapture = capture;
          run.audio = audio.create(capture, (state) => takeAudioState(run, state));
          run.audio.setMicMuted(store.micMuted());
          run.audio.setPlaybackMuted(store.playbackMuted());
          const unsubscribe = control.observe(run.session, (event) => takeObservation(run, event), view.history);
          if (live !== run || run.ending) {
            unsubscribe();
            return;
          }
          run.unsubscribe = unsubscribe;
          const adapter = run.audio;
          await bounded(
            async () => {
              if (live === run && !run.ending) await adapter.start(run.session);
            },
            startMs,
            run.lifetime.signal,
          );
          await Promise.resolve(run.ending);
        } catch (error) {
          if (live === run && !run.ending)
            await finish(run, 'failure', error instanceof VoiceDeadline ? 'startTimedOut' : 'startFailed');
        }
      }

      async function requestStart(attempt: StartAttempt): Promise<void> {
        const deadline = Date.now() + (attempt.params.takeover ? endMs : startMs);
        try {
          if (!attempt.saved) {
            attempt.saved = await bounded(
              (signal) => saved.read(attempt.params.voiceChatRef, signal),
              startMs,
              attempt.lifetime.signal,
            );
            const { history } = attempt.saved;
            if (history.chatRef.type !== 'voice' || !sameVoiceChat(history.chatRef, attempt.params.voiceChatRef))
              throw new Error('Unexpected saved voice conversation.');
            VoicePluginPolicyInputSchema.parse(attempt.saved.policy ?? {});
          }
          do {
            const ms = deadline - Date.now();
            if (ms <= 0) throw new VoiceDeadline();
            const reply = await bounded(
              () =>
                bounded((signal) => {
                  const request = control.start(attempt.params, signal);
                  // An aborted caller can still receive proof of an assignment. Only clean up that exact session.
                  void request.then(
                    (response) => cleanupLateStart(attempt, response),
                    () => undefined,
                  );
                  return request;
                }, ms),
              ms,
              attempt.lifetime.signal,
            );
            if (pending !== attempt) {
              cleanupLateStart(attempt, reply);
              return;
            }
            if (!reply.ok) {
              const challenge = reply.error.code === 'SESSION_CONFLICT' ? reply.error.context.takeover : undefined;
              if (challenge && Date.parse(challenge.expiresAt) > Date.now()) {
                const expiresAt = Date.parse(challenge.expiresAt);
                attempt.challenge = { token: challenge.token, expiresAt };
                attempt.challengeTimer = setTimeout(
                  () => retireStart(attempt, 'takeoverExpired'),
                  expiresAt - Date.now(),
                );
                patchState(store, { phase: 'takeover', takeoverExpiresAt: expiresAt });
              } else {
                retireStart(attempt, 'startFailed');
              }
              return;
            }
            if (reply.result.startId !== attempt.params.startId) throw new Error('Unexpected voice start receipt.');
            if (reply.result.kind === 'assigned') {
              await establish(attempt, reply.result.status, attempt.saved);
              return;
            }
            if (
              !attempt.params.takeover ||
              !sameVoiceChat(reply.result.status.session.voiceChatRef, attempt.params.voiceChatRef)
            )
              throw new Error('Unexpected takeover reservation.');
            attempt.reserved = true;
            await pause(attempt.lifetime.signal);
          } while (pending === attempt);
        } catch (error) {
          retireStart(attempt, error instanceof VoiceDeadline ? 'startTimedOut' : 'startFailed');
        }
      }

      async function start(ref: VoiceChatRef): Promise<void> {
        if (
          destroyed ||
          reconciliation ||
          pending ||
          live?.ending ||
          (live && sameVoiceChat(live.session.voiceChatRef, ref))
        )
          return;
        reservation ??= capturePort.reserveLive();
        if (!reservation) {
          patchState(store, { issue: 'captureBusy' });
          return;
        }
        stopEndCue?.();
        stopEndCue = undefined;
        const attempt = (pending = {
          params: { voiceChatRef: ref, startId: crypto.randomUUID() },
          lifetime: new AbortController(),
        });
        patchState(store, { pendingChat: ref, issue: undefined });
        if (live && !(await finish(live, 'chatSwitch'))) {
          retireStart(attempt, store.issue());
          return;
        }
        if (pending !== attempt) return;
        patchState(store, { phase: 'starting' });
        await requestStart(attempt);
      }

      async function confirmTakeover(): Promise<void> {
        const attempt = pending;
        const challenge = attempt?.challenge;
        if (!attempt || !challenge) return;
        if (Date.now() >= challenge.expiresAt) return retireStart(attempt, 'takeoverExpired');
        clearTimeout(attempt.challengeTimer);
        attempt.challenge = undefined;
        attempt.params = { ...attempt.params, takeover: { token: challenge.token } };
        patchState(store, { phase: 'starting', takeoverExpiresAt: undefined });
        await requestStart(attempt);
      }

      async function submitInput(run: Conversation, input: Text): Promise<void> {
        run.inputSending = input;
        const previous = store.pendingInput();
        patchState(store, {
          pendingInput: {
            ...input,
            state: 'sending',
            receipt: previous?.inputId === input.inputId ? previous.receipt : undefined,
          },
        });
        const currentInput = () => {
          if (live !== run || run.ending) return undefined;
          const current = store.pendingInput();
          return current?.inputId === input.inputId ? current : undefined;
        };
        try {
          const reply = await bounded(
            (signal) => {
              const result = control.submit(run.session, input, signal);
              // A late positive receipt is durable evidence even when the transient slot has moved on.
              void result.then(
                (reply) => {
                  if (reply.ok && reply.result.inputId === input.inputId) observeTextAcceptance(run, input.inputId);
                },
                () => undefined,
              );
              return result;
            },
            heartbeatTimeoutMs,
            run.lifetime.signal,
          );
          const current = currentInput();
          if (!current) return;
          if (!reply.ok) {
            if (!current.receipt) patchState(store, { pendingInput: { ...current, state: 'rejected' } });
            else patchState(store, { pendingInput: { ...current, state: 'unknown' } });
            return;
          }
          if (reply.result.inputId !== input.inputId) throw new Error('Unexpected voice input receipt.');
          const { messageId, historySeq, inputStatus } = reply.result;
          patchState(store, { pendingInput: { ...input, state: inputStatus, receipt: { messageId, historySeq } } });
        } catch {
          const current = currentInput();
          if (current) patchState(store, { pendingInput: { ...current, state: 'unknown' } });
        } finally {
          run.inputSending = undefined;
        }
      }

      return {
        start,
        /** Start by the saved ref; the authenticated host restores its own confirmed provider context. */
        resume: start,
        confirmTakeover,
        declineTakeover() {
          if (pending?.challenge) retireStart(pending, 'takeoverDeclined');
        },
        cancelStart() {
          if (pending) retireStart(pending, 'cancelled');
          else if (live && (store.phase() === 'starting' || store.audioState().phase === 'starting')) {
            void finish(live, 'failure', 'cancelled');
          }
        },
        end() {
          if (pending) retireStart(pending, 'cancelled');
          return live ? finish(live, 'hangup') : Promise.resolve(false);
        },
        reconnectAudio() {
          if (live && store.audioState().phase === 'reconnect-required') return reconnectAudio(live);
          return undefined;
        },
        setMicMuted(muted: boolean) {
          if (store.micMuted() === muted) return;
          patchState(store, { micMuted: muted });
          if (!live || store.phase() !== 'connected') return;
          const canPlay = store.audioState().phase === 'active' && !store.audioState().issue && !store.playbackMuted();
          if (canPlay && !muted) live.readyCueHandled = true;
          live.audio?.setMicMuted(muted);
          if (canPlay) live.audio?.playCue?.(muted ? 'mute' : 'unmute');
        },
        setPlaybackMuted(muted: boolean) {
          patchState(store, { playbackMuted: muted });
          if (muted) {
            stopEndCue?.();
            stopEndCue = undefined;
          }
          if (store.phase() === 'connected') live?.audio?.setPlaybackMuted(muted);
        },
        continueConversation() {
          if (live && store.countdownSeconds() !== undefined) noteActivity(live);
        },
        async sendText(text: string) {
          if (!live || live.inputSending || !store.canSendText()) return;
          const input = VoiceSubmitTextParamsSchema.safeParse({ inputId: crypto.randomUUID(), text });
          if (input.success) await submitInput(live, input.data);
        },
        async retryText() {
          const input = store.pendingInput();
          if (live && !live.inputSending && store.phase() === 'connected' && input?.state === 'unknown') {
            await submitInput(live, { inputId: input.inputId, text: input.text });
          }
        },
        dismissInputStatus(inputId: string) {
          const input = store.pendingInput();
          if (!live || live.ending || live.inputSending || input?.inputId !== inputId || input.state === 'sending')
            return;
          patchState(store, { pendingInput: undefined });
        },
        async refreshActiveContext() {
          if (live && !live.ending) await refreshActive(live);
        },
        _destroyConversation() {
          destroyed = true;
          stopEndCue?.();
          reconciliation?.abort();
          if (pending) retireStart(pending);
          if (live) retireConversation(live);
        },
      };
    }),
  );
}
