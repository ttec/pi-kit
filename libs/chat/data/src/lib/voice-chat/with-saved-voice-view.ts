import { inject } from '@angular/core';
import { patchState, signalStoreFeature, withMethods, withState } from '@ngrx/signals';
import type { HistoryPage, VoiceChatRef } from '@pi-kit/protocol';
import { VoiceConversationHistory } from './voice-conversation-ports';
import { bounded, sameVoiceChat, startMs } from './voice-control-requests';

interface SavedVoiceView {
  ref: VoiceChatRef;
  status: 'loading' | 'ready' | 'unavailable';
  history?: HistoryPage;
}

export function withSavedVoiceView() {
  return signalStoreFeature(
    withState<{ savedView: SavedVoiceView | undefined }>({ savedView: undefined }),
    withMethods((store) => {
      const history = inject(VoiceConversationHistory);
      let request: AbortController | undefined;

      async function openVoiceChat(ref: VoiceChatRef): Promise<void> {
        request?.abort();
        const reading = (request = new AbortController());
        patchState(store, { savedView: { ref, status: 'loading' } });
        try {
          const { history: page } = await bounded((signal) => history.read(ref, signal), startMs, reading.signal);
          if (request !== reading) return;
          if (page.chatRef.type !== 'voice' || !sameVoiceChat(ref, page.chatRef))
            throw new Error('Unexpected saved voice conversation.');
          patchState(store, { savedView: { ref, status: 'ready', history: page } });
        } catch {
          if (request === reading) patchState(store, { savedView: { ref, status: 'unavailable' } });
        } finally {
          if (request === reading) request = undefined;
        }
      }

      function destroy(): void {
        request?.abort();
        request = undefined;
      }

      return {
        openVoiceChat,
        closeVoiceView() {
          destroy();
          patchState(store, { savedView: undefined });
        },
        _acceptSavedVoiceHistory(ref: VoiceChatRef, page: HistoryPage) {
          const selected = store.savedView()?.ref;
          if (!request && selected && sameVoiceChat(ref, selected))
            patchState(store, { savedView: { ref, status: 'ready', history: page } });
        },
        _refreshSavedVoiceView(ref: VoiceChatRef) {
          const selected = store.savedView()?.ref;
          if (selected && sameVoiceChat(ref, selected)) void openVoiceChat(selected);
        },
        _destroySavedVoiceView: destroy,
      };
    }),
  );
}
