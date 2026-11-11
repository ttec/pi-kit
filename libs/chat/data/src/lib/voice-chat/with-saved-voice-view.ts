import { inject } from '@angular/core';
import { patchState, signalStoreFeature, withMethods, withState } from '@ngrx/signals';
import type { HistoryPage, VoiceCaptionHistory, VoiceChatRef } from '@pi-kit/protocol';
import { VoiceConversationHistory, type VoiceHistoryContinuation } from './voice-conversation-ports';
import { bounded, sameVoiceChat, startMs } from './voice-control-requests';

interface SavedVoiceView {
  ref: VoiceChatRef;
  visit: number;
  status: 'loading' | 'ready' | 'unavailable';
  history?: HistoryPage;
  captionPresentation?: VoiceCaptionHistory['items'];
  loadingOlder?: boolean;
}

const maxLiveGapPages = 8;
type CaptionPresentation = VoiceCaptionHistory['items'];

function mergePresentation(
  items: HistoryPage['items'],
  previous: CaptionPresentation = [],
  next: CaptionPresentation = [],
): CaptionPresentation {
  const byId = new Map([...previous, ...next].map((entry) => [entry.messageId, entry]));
  return items.flatMap(({ id }) => {
    const entry = byId.get(id);
    return entry ? [entry] : [];
  });
}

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
        const view = await bounded(
          (boundedSignal) => (older ? history.read(ref, boundedSignal, older) : history.read(ref, boundedSignal)),
          startMs,
          signal,
        );
        const { chatRef } = view.history;
        if (chatRef.type !== 'voice' || !sameVoiceChat(ref, chatRef))
          throw new Error('Unexpected saved voice conversation.');
        return view;
      }

      async function openVoiceChat(ref: VoiceChatRef): Promise<void> {
        destroy();
        const reading = (request = new AbortController());
        const selected: SavedVoiceView = { ref, visit: ++visit, status: 'loading' };
        patchState(store, { savedView: selected });
        try {
          const { history, captionPresentation } = await read(ref, reading.signal);
          if (request !== reading) return;
          patchState(store, { savedView: { ...selected, status: 'ready', history, captionPresentation } });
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
          let result: Awaited<ReturnType<typeof read>>;
          try {
            result = await read(selected.ref, reading.signal, { cursor: previous.nextCursor, before });
          } catch {
            // The history cursor can expire or be invalidated by an update to the frozen snapshot.
            if (olderRequest !== reading) return;
            before = first.id;
            result = await read(selected.ref, reading.signal, { before });
          }
          const current = store.savedView();
          if (olderRequest !== reading || !current?.history || current.history.items[0]?.id !== first.id) return;
          const loaded = new Set(current.history.items.map(({ id }) => id));
          const older = result.history.items.filter(({ id }) => !loaded.has(id));
          const items = [...older, ...current.history.items];
          continuationBefore = before;
          patchState(store, {
            savedView: {
              ...current,
              history: { ...current.history, items, nextCursor: result.history.nextCursor },
              captionPresentation: mergePresentation(items, current.captionPresentation, result.captionPresentation),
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

      function mergeLatest(selected: SavedVoiceView, page: HistoryPage, presentation?: CaptionPresentation): boolean {
        const previous = selected.history;
        if (previous?.items.length && page.items.length) {
          const latestIds = new Set(page.items.map(({ id }) => id));
          const prefixLength = previous.items.findIndex(({ id }) => latestIds.has(id));
          if (prefixLength < 0) return false;
          const overlap = page.items.findIndex(({ id }) => id === previous.items[prefixLength].id);
          const items = [...previous.items.slice(0, prefixLength), ...page.items.slice(overlap)];
          patchState(store, {
            savedView: {
              ...selected,
              status: 'ready',
              history: {
                ...page,
                items,
                nextCursor: previous.nextCursor,
              },
              captionPresentation: mergePresentation(items, selected.captionPresentation, presentation),
            },
          });
          return true;
        }
        olderRequest?.abort();
        olderRequest = undefined;
        continuationBefore = undefined;
        patchState(store, {
          savedView: {
            ...selected,
            status: 'ready',
            loadingOlder: false,
            history: page,
            captionPresentation: presentation,
          },
        });
        return true;
      }

      async function acceptLatest(
        ref: VoiceChatRef,
        page: HistoryPage,
        expectedVisit?: number,
        presentation?: CaptionPresentation,
      ): Promise<void> {
        const selected = store.savedView();
        if (!selected || selected.visit !== expectedVisit || !sameVoiceChat(ref, selected.ref)) return;
        gapRequest?.abort();
        gapRequest = undefined;
        if (mergeLatest(selected, page, presentation) || !page.nextCursor) return;

        const reading = (gapRequest = new AbortController());
        try {
          await bounded(
            async (signal) => {
              // A byte-limited page or a live burst can leave a gap after the last visible message.
              let cursor = page.nextCursor;
              let items = page.items;
              let captions = presentation ?? [];
              for (let count = 0; cursor && count < maxLiveGapPages; count++) {
                const preceding = await read(ref, signal, { cursor });
                signal.throwIfAborted();
                const current = store.savedView();
                if (gapRequest !== reading || !current || current.visit !== expectedVisit) return;
                items = [...preceding.history.items, ...items];
                captions = [...(preceding.captionPresentation ?? []), ...captions];
                if (mergeLatest(current, { ...page, items }, captions)) return;
                cursor = preceding.history.nextCursor;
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
        _acceptSavedVoiceHistory(
          ref: VoiceChatRef,
          page: HistoryPage,
          expectedVisit?: number,
          presentation?: CaptionPresentation,
        ) {
          if (!request) void acceptLatest(ref, page, expectedVisit, presentation);
        },
        async _refreshSavedVoiceView(ref: VoiceChatRef) {
          const selected = store.savedView();
          if (request || !selected || !sameVoiceChat(ref, selected.ref)) return;
          const reading = (request = new AbortController());
          try {
            const result = await read(ref, reading.signal);
            if (request === reading)
              await acceptLatest(ref, result.history, selected.visit, result.captionPresentation);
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
