import { inject } from '@angular/core';
import { patchState, signalStoreFeature, withMethods, withState } from '@ngrx/signals';
import type { HistoryPage, VoiceChatRef } from '@pi-kit/protocol';
import { VoiceConversationHistory, type VoiceHistoryContinuation } from './voice-conversation-ports';
import { bounded, sameVoiceChat, startMs } from './voice-control-requests';

interface SavedVoiceView {
  ref: VoiceChatRef;
  visit: number;
  status: 'loading' | 'ready' | 'unavailable';
  history?: HistoryPage;
  loadingOlder?: boolean;
}

const maxLiveGapPages = 8;

export function withSavedVoiceView() {
  return signalStoreFeature(
    withState<{ savedView: SavedVoiceView | undefined }>({ savedView: undefined }),
    withMethods((store) => {
      const history = inject(VoiceConversationHistory);
      let request: AbortController | undefined;
      let olderRequest: AbortController | undefined;
      let gapRequest: AbortController | undefined;
      let continuationBefore: string | undefined;
      let visit = 0;

      async function read(ref: VoiceChatRef, signal: AbortSignal, older?: VoiceHistoryContinuation) {
        const { history: page } = await bounded(
          (boundedSignal) => (older ? history.read(ref, boundedSignal, older) : history.read(ref, boundedSignal)),
          startMs,
          signal,
        );
        if (page.chatRef.type !== 'voice' || !sameVoiceChat(ref, page.chatRef))
          throw new Error('Unexpected saved voice conversation.');
        return page;
      }

      async function openVoiceChat(ref: VoiceChatRef): Promise<void> {
        destroy();
        const reading = (request = new AbortController());
        const selected: SavedVoiceView = { ref, visit: ++visit, status: 'loading' };
        patchState(store, { savedView: selected });
        try {
          const page = await read(ref, reading.signal);
          if (request !== reading) return;
          patchState(store, { savedView: { ...selected, status: 'ready', history: page } });
        } catch {
          if (request === reading) patchState(store, { savedView: { ...selected, status: 'unavailable' } });
        } finally {
          if (request === reading) request = undefined;
        }
      }

      async function loadOlderVoiceHistory(): Promise<void> {
        const selected = store.savedView();
        const previous = selected?.history;
        const first = previous?.items[0];
        if (!selected || !previous?.nextCursor || !first || olderRequest) return;
        const reading = (olderRequest = new AbortController());
        patchState(store, { savedView: { ...selected, loadingOlder: true } });
        let before = continuationBefore;
        try {
          let page: HistoryPage;
          try {
            page = await read(selected.ref, reading.signal, { cursor: previous.nextCursor, before });
          } catch {
            // The history cursor can expire or be invalidated by an update to the frozen snapshot.
            if (olderRequest !== reading) return;
            before = first.id;
            page = await read(selected.ref, reading.signal, { before });
          }
          const current = store.savedView();
          if (olderRequest !== reading || !current?.history || current.history.items[0]?.id !== first.id) return;
          const loaded = new Set(current.history.items.map(({ id }) => id));
          const older = page.items.filter(({ id }) => !loaded.has(id));
          continuationBefore = before;
          patchState(store, {
            savedView: {
              ...current,
              history: { ...current.history, items: [...older, ...current.history.items], nextCursor: page.nextCursor },
            },
          });
        } catch {
          // Keep the current transcript and let the user retry.
        } finally {
          if (olderRequest === reading) {
            olderRequest = undefined;
            const current = store.savedView();
            if (current) patchState(store, { savedView: { ...current, loadingOlder: false } });
          }
        }
      }

      function mergeLatest(selected: SavedVoiceView, page: HistoryPage): boolean {
        const previous = selected.history;
        if (previous?.items.length && page.items.length) {
          const latestIds = new Set(page.items.map(({ id }) => id));
          const prefixLength = previous.items.findIndex(({ id }) => latestIds.has(id));
          if (prefixLength < 0) return false;
          const overlap = page.items.findIndex(({ id }) => id === previous.items[prefixLength].id);
          patchState(store, {
            savedView: {
              ...selected,
              status: 'ready',
              history: {
                ...page,
                items: [...previous.items.slice(0, prefixLength), ...page.items.slice(overlap)],
                nextCursor: previous.nextCursor,
              },
            },
          });
          return true;
        }
        olderRequest?.abort();
        olderRequest = undefined;
        continuationBefore = undefined;
        patchState(store, { savedView: { ...selected, status: 'ready', loadingOlder: false, history: page } });
        return true;
      }

      async function acceptLatest(ref: VoiceChatRef, page: HistoryPage, expectedVisit?: number): Promise<void> {
        const selected = store.savedView();
        if (!selected || selected.visit !== expectedVisit || !sameVoiceChat(ref, selected.ref)) return;
        gapRequest?.abort();
        gapRequest = undefined;
        if (mergeLatest(selected, page) || !page.nextCursor) return;

        const reading = (gapRequest = new AbortController());
        try {
          await bounded(
            async (signal) => {
              // A byte-limited page or a live burst can leave a gap after the last visible message.
              let cursor = page.nextCursor;
              let items = page.items;
              for (let count = 0; cursor && count < maxLiveGapPages; count++) {
                const preceding = await read(ref, signal, { cursor });
                signal.throwIfAborted();
                const current = store.savedView();
                if (gapRequest !== reading || !current || current.visit !== expectedVisit) return;
                items = [...preceding.items, ...items];
                if (mergeLatest(current, { ...page, items })) return;
                cursor = preceding.nextCursor;
              }
            },
            startMs,
            reading.signal,
          );
        } catch {
          // Leave the last continuous transcript visible if the gap cannot be filled.
        } finally {
          if (gapRequest === reading) gapRequest = undefined;
        }
      }

      function destroy(): void {
        request?.abort();
        request = undefined;
        olderRequest?.abort();
        olderRequest = undefined;
        gapRequest?.abort();
        gapRequest = undefined;
        continuationBefore = undefined;
      }

      return {
        openVoiceChat,
        loadOlderVoiceHistory,
        closeVoiceView() {
          destroy();
          patchState(store, { savedView: undefined });
        },
        _acceptSavedVoiceHistory(ref: VoiceChatRef, page: HistoryPage, expectedVisit?: number) {
          if (!request) void acceptLatest(ref, page, expectedVisit);
        },
        async _refreshSavedVoiceView(ref: VoiceChatRef) {
          const selected = store.savedView();
          if (request || !selected || !sameVoiceChat(ref, selected.ref)) return;
          const reading = (request = new AbortController());
          try {
            const page = await read(ref, reading.signal);
            if (request === reading) void acceptLatest(ref, page, selected.visit);
          } catch {
            // Keep the last confirmed transcript.
          } finally {
            if (request === reading) request = undefined;
          }
        },
        _destroySavedVoiceView: destroy,
      };
    }),
  );
}
