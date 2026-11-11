import { computed, inject, type Signal } from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { sameVoiceRef, VoiceConversationPresentation } from './voice-view-ports';

export const voiceStatusLabels = {
  stopped: 'chat.voiceConversationView.controls.stopped',
  connecting: 'chat.voiceConversationView.controls.connecting',
  connected: 'chat.voiceConversationView.controls.connected',
  ready: 'chat.voiceConversationView.controls.speakingReady',
  muted: 'chat.voiceConversationView.controls.microphoneMuted',
  reconnecting: 'chat.voiceConversationView.controls.reconnecting',
  disconnected: 'chat.voiceConversationView.controls.disconnected',
  ending: 'chat.voiceConversationView.view.ending',
  takeover: 'chat.voiceConversationView.controls.takeoverPending',
} as const;

export function injectVoiceSessionActions(ref: Signal<VoiceChatRef>) {
  const store = inject(VoiceConversationStore);
  const presentation = inject(VoiceConversationPresentation, { optional: true });
  const active = computed(() => sameVoiceRef(store.active()?.session.voiceChatRef, ref()));
  const details = computed(() => presentation?.details(ref()));
  const resume = computed(() => sameVoiceRef(store.lastStartedChat(), ref()) || !!details()?.hasPriorSession);
  const status = computed<keyof typeof voiceStatusLabels>(() => {
    const phase = store.phase();
    if (sameVoiceRef(store.pendingChat(), ref())) {
      if (phase === 'takeover') return 'takeover';
      if (phase === 'starting' || phase === 'ending') return 'connecting';
    }
    if (!active()) return 'stopped';
    if (phase === 'ending') return 'ending';
    if (phase !== 'connected') return 'connecting';
    const audio = store.audioState();
    if (audio.phase === 'reconnecting' || audio.phase === 'switching') return 'reconnecting';
    if (audio.phase === 'reconnect-required' || audio.issue) return 'disconnected';
    if (audio.phase === 'starting') return 'connecting';
    if (store.micMuted()) return 'muted';
    if (audio.phase !== 'active') return 'connecting';
    if (audio.captureReady === false) return 'connecting';
    return audio.captureReady ? 'ready' : 'connected';
  });
  const canStart = computed(() => {
    const phase = store.phase();
    const selected = details();
    const saved = store.savedView();
    return (
      !active() &&
      (phase === 'idle' || phase === 'connected') &&
      !store.reconcilingStart() &&
      !(saved?.status === 'unavailable' && sameVoiceRef(saved.ref, ref())) &&
      !!selected &&
      selected.canStart !== false
    );
  });

  return {
    active,
    resume,
    status,
    canStart,
    start: () => {
      if (!canStart()) return;
      return resume() ? store.resume(ref()) : store.start(ref());
    },
  };
}
