import { signalStore, withHooks } from '@ngrx/signals';
import { withSavedVoiceView } from './with-saved-voice-view';
import { withVoiceConversation } from './with-voice-conversation';

/** Shell-lived state. Instantiate in the authenticated app surface, never in a voice view. */
export const VoiceConversationStore = signalStore(
  { providedIn: 'root' },
  withSavedVoiceView(),
  withVoiceConversation(),
  withHooks({
    onDestroy(store) {
      store._destroyConversation();
      store._destroySavedVoiceView();
    },
  }),
);
