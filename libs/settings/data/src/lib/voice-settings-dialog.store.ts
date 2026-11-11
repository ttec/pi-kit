import { inject } from '@angular/core';
import { patchState, signalStore, withMethods, withState } from '@ngrx/signals';
import { Language, type LanguageCode } from '@pi-kit/i18n';
import {
  VoiceSettingsFrameMessageSchema,
  VoiceSettingsHostMessageSchema,
  type VoiceSettingsFrameMessage,
  type VoiceSettingsHostMessage,
} from '@pi-kit/protocol';

type HostPayload<T extends VoiceSettingsHostMessage['type']> = Extract<
  VoiceSettingsHostMessage,
  { type: T }
>['payload'];
type FramePayload<T extends VoiceSettingsFrameMessage['type']> = Extract<
  VoiceSettingsFrameMessage,
  { type: T }
>['payload'];
export type VoiceSettingsSaveResult = {
  [T in 'saved' | 'validationFailed' | 'saveFailed']: { type: T; payload: HostPayload<T> };
}['saved' | 'validationFailed' | 'saveFailed'];

/** T10 owns these closures and their authoritative chat/plugin/slot binding. They must return secret-free canonical results. */
export interface VoiceSettingsSource {
  resourceId: string;
  init: HostPayload<'init'>;
  save(candidate: FramePayload<'candidate'>, signal: AbortSignal): Promise<VoiceSettingsSaveResult>;
  options(request: FramePayload<'options'>, signal: AbortSignal): Promise<HostPayload<'optionsResult'>['options']>;
  close?(): Promise<void>;
}

type Phase = 'loading' | 'ready' | 'collecting' | 'saving' | 'saved' | 'failed' | 'closed';
/** Only presentation status enters signals. Replacement credentials exist solely in the active save call. */
export const VoiceSettingsDialogStore = signalStore(
  withState<{ phase: Phase; error: string; dialogId: string }>({ phase: 'closed', error: '', dialogId: '' }),
  withMethods((store) => {
    const language = inject(Language);
    let generation = 0;
    let abort: AbortController | undefined;
    let send: ((message: VoiceSettingsHostMessage) => void) | undefined;
    let seen = new Set<string>();
    let pendingChanges: FramePayload<'candidate'>['secretChanges'] | undefined;
    let closeSource: (() => Promise<void>) | undefined;
    const clearChanges = (changes: FramePayload<'candidate'>['secretChanges'] | undefined) => {
      for (const change of Object.values(changes ?? {})) {
        if (change.action === 'replace') change.value = '';
      }
    };
    const emit = (type: VoiceSettingsHostMessage['type'], payload: unknown): boolean => {
      const parsed = VoiceSettingsHostMessageSchema.safeParse({
        v: 1,
        dialogId: store.dialogId(),
        messageId: crypto.randomUUID(),
        type,
        payload,
      });
      if (!parsed.success || !send) return false;
      send(parsed.data);
      return true;
    };
    const close = () => {
      generation++;
      const release = closeSource;
      closeSource = undefined;
      if (release) void release().catch(() => undefined);
      abort?.abort();
      clearChanges(pendingChanges);
      pendingChanges = undefined;
      abort = undefined;
      send = undefined;
      seen.clear();
      patchState(store, { phase: 'closed', error: '' });
    };
    return {
      close,
      fail() {
        close();
        patchState(store, { phase: 'failed', error: language.t('settings.voiceEditor.unavailable') });
      },
      collect() {
        if (store.phase() !== 'ready') return;
        patchState(store, { phase: 'collecting', error: '' });
        emit('collect', {});
      },
      start(source: VoiceSettingsSource, locale: LanguageCode, post: (message: VoiceSettingsHostMessage) => void) {
        close();
        closeSource = source.close?.bind(source);
        const current = generation;
        const controller = new AbortController();
        abort = controller;
        send = post;
        seen = new Set();
        patchState(store, { phase: 'loading', dialogId: crypto.randomUUID() });
        const active = () => current === generation && !controller.signal.aborted;
        return async (input: unknown): Promise<void> => {
          if (!active()) return;
          const parsed = VoiceSettingsFrameMessageSchema.safeParse(input);
          if (!parsed.success || parsed.data.dialogId !== store.dialogId() || seen.has(parsed.data.messageId)) return;
          // Keep replay bookkeeping bounded; a new dialog is required after this many messages.
          if (seen.size >= 4096) {
            close();
            return;
          }
          seen.add(parsed.data.messageId);
          const message = parsed.data;
          if (message.type === 'ready') {
            if (store.phase() !== 'loading' || !message.payload.supportedVersions.includes(1)) return;
            if (!emit('init', { ...source.init, uiLanguage: locale })) {
              close();
              patchState(store, { phase: 'failed', error: language.t('settings.voiceEditor.unavailable') });
              return;
            }
            patchState(store, { phase: 'ready' });
          } else if (
            message.type === 'options' &&
            store.phase() === 'ready' &&
            source.init.capabilities.includes('options')
          ) {
            try {
              const options = await source.options(message.payload, controller.signal);
              if (active() && !emit('optionsResult', { requestMessageId: message.messageId, options }))
                throw new Error();
            } catch {
              if (active())
                emit('optionsFailed', {
                  requestMessageId: message.messageId,
                  code: 'INVALID_ARGUMENT',
                  message: language.t('settings.voiceEditor.optionsFailed'),
                });
            }
          } else if (message.type === 'candidate' && store.phase() === 'collecting') {
            if (
              !source.init.capabilities.includes('secretChanges') &&
              Object.keys(message.payload.secretChanges).length
            )
              return;
            patchState(store, { phase: 'saving' });
            pendingChanges = message.payload.secretChanges;
            try {
              const result = await source.save(message.payload, controller.signal);
              if (!active()) return;
              if (!emit(result.type, result.payload)) throw new Error();
              patchState(store, {
                phase: result.type === 'saved' ? 'saved' : 'ready',
                error:
                  result.type === 'saved'
                    ? ''
                    : language.t(
                        result.type === 'validationFailed' &&
                          result.payload.fieldErrors.some(({ code }) => code === 'REQUIRED_CREDENTIAL')
                          ? 'settings.voiceEditor.requiredCredential'
                          : 'settings.voiceEditor.saveFailed',
                      ),
              });
            } catch {
              if (active()) {
                const error = language.t('settings.voiceEditor.saveFailed');
                emit('saveFailed', { code: 'STORAGE_FAILED', message: error });
                patchState(store, { phase: 'ready', error });
              }
            } finally {
              clearChanges(message.payload.secretChanges);
              if (pendingChanges === message.payload.secretChanges) pendingChanges = undefined;
            }
          }
        };
      },
    };
  }),
);
