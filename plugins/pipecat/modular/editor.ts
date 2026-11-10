import type { VoiceSettingsFrameMessage, VoiceSettingsHostMessage } from '@pi-kit/protocol';
import {
  liveBackendModels,
  liveLanguages,
  liveModel,
  liveProfileId,
  liveVoiceForLanguage,
} from '../live/config-options';
import { modularLanguages, modularModels, modularProvider, modularVoices } from './config-options';

type Init = Extract<VoiceSettingsHostMessage, { type: 'init' }>['payload'];
type Candidate = Extract<VoiceSettingsFrameMessage, { type: 'candidate' }>['payload'];
type Phase = keyof typeof modularModels;

interface EditorRuntime {
  onMessage(listener: (message: VoiceSettingsHostMessage) => void): void;
  send(message: { type: 'candidate'; payload: Candidate }): void;
}

const copy = {
  en: {
    title: 'Modular voice profile',
    liveTitle: 'GPT-Live voice profile',
    backendModel: 'Client delegation model',
    stt: 'Speech recognition',
    llm: 'Language model',
    tts: 'Speech synthesis',
    model: 'Model',
    provider: 'Provider',
    voice: 'Voice',
    language: 'Conversation language',
    key: 'OpenAI API key',
    saved: 'Key saved',
    missing: 'No key saved',
    keep: 'Keep current setting',
    replace: 'Enter a new key',
    clear: 'Remove saved key',
    invalid: 'Check the selected options and try again.',
  },
  de: {
    title: 'Modulares Sprachprofil',
    liveTitle: 'GPT-Live-Sprachprofil',
    backendModel: 'Modell f�r delegierte Anfragen',
    stt: 'Spracherkennung',
    llm: 'Sprachmodell',
    tts: 'Sprachausgabe',
    model: 'Modell',
    provider: 'Anbieter',
    voice: 'Stimme',
    language: 'Gesprächssprache',
    key: 'OpenAI-API-Schlüssel',
    saved: 'Schlüssel gespeichert',
    missing: 'Kein Schlüssel gespeichert',
    keep: 'Aktuelle Einstellung behalten',
    replace: 'Neuen Schlüssel eingeben',
    clear: 'Gespeicherten Schlüssel entfernen',
    invalid: 'Prüfe die gewählten Einstellungen und versuche es erneut.',
  },
} as const;

function appendText(parent: HTMLElement, tag: 'h1' | 'h2' | 'p', text: string) {
  const element = document.createElement(tag);
  element.textContent = text;
  parent.append(element);
  return element;
}

function labeled(parent: HTMLElement, title: string, input: HTMLElement): void {
  const label = document.createElement('label');
  label.append(title, input);
  parent.append(label);
}

function select(
  parent: HTMLElement,
  title: string,
  options: readonly string[],
  selected: unknown,
  labels?: Readonly<Record<string, string>>,
): HTMLSelectElement {
  const input = document.createElement('select');
  for (const value of options) input.add(new Option(labels?.[value] ?? value, value));
  if (typeof selected === 'string' && options.includes(selected)) input.value = selected;
  labeled(parent, title, input);
  return input;
}

function currentModel(values: Init['values'], phase: Phase): unknown {
  const phaseValues = values.fixedConfig?.[phase];
  return phaseValues && typeof phaseValues === 'object' && 'model' in phaseValues ? phaseValues.model : undefined;
}

function render(root: HTMLElement, init: Init) {
  const labels = copy[init.uiLanguage];
  const isSavedChat = init.scope === 'voiceChat' && init.mode === 'edit';
  const languageLabels = { en: 'English', de: 'Deutsch' };
  const live = init.values.profileId === liveProfileId;
  root.replaceChildren();
  appendText(root, 'h1', live ? labels.liveTitle : labels.title);

  function phaseModel(phase: Phase) {
    const section = document.createElement('section');
    root.append(section);
    appendText(section, 'h2', labels[phase]);
    appendText(section, 'p', `${labels.provider}: OpenAI`);
    const model = select(section, labels.model, modularModels[phase], currentModel(init.values, phase));
    model.disabled = isSavedChat;
    return model;
  }
  let phases: { stt: HTMLSelectElement; llm: HTMLSelectElement; tts: HTMLSelectElement } | undefined;
  let backendModel: HTMLSelectElement | undefined;
  if (live) {
    appendText(root, 'p', `${labels.provider}: OpenAI � ${liveModel}`);
    backendModel = select(root, labels.backendModel, liveBackendModels, init.values.fixedConfig?.backendModel);
    backendModel.disabled = isSavedChat;
  } else {
    phases = { stt: phaseModel('stt'), llm: phaseModel('llm'), tts: phaseModel('tts') };
  }
  const language = select(
    root,
    labels.language,
    live ? liveLanguages : modularLanguages,
    init.values.mutableConfig?.language,
    languageLabels,
  );
  const initialVoice = language.value === 'de' ? liveVoiceForLanguage.de : liveVoiceForLanguage.en;
  const voice = select(root, labels.voice, live ? [initialVoice] : modularVoices, init.values.mutableConfig?.voice);
  if (live) {
    language.addEventListener('change', () => {
      const selectedVoice = language.value === 'de' ? liveVoiceForLanguage.de : liveVoiceForLanguage.en;
      voice.replaceChildren(new Option(selectedVoice, selectedVoice));
    });
  }
  const keyStatus = appendText(
    root,
    'p',
    init.secretStatus[modularProvider] === 'present' ? labels.saved : labels.missing,
  );
  const notice = appendText(root, 'p', '');
  notice.setAttribute('role', 'alert');

  const keyAction = document.createElement('select');
  const password = document.createElement('input');
  password.type = 'password';
  password.autocomplete = 'off';
  password.disabled = true;
  if (init.capabilities.includes('secretChanges')) {
    keyAction.add(new Option(labels.keep, 'keep'));
    keyAction.add(new Option(labels.replace, 'replace'));
    keyAction.add(new Option(labels.clear, 'clear'));
    labeled(root, labels.key, keyAction);
    labeled(root, labels.replace, password);
    keyAction.addEventListener('change', () => {
      password.disabled = keyAction.value !== 'replace';
      if (password.disabled) password.value = '';
    });
  }

  return {
    collect(): Candidate {
      const secretChanges: Candidate['secretChanges'] = {};
      if (keyAction.value === 'replace' && password.value)
        secretChanges[modularProvider] = { action: 'replace', value: password.value };
      if (keyAction.value === 'clear') secretChanges[modularProvider] = { action: 'clear' };
      const mutableConfig = { language: language.value, voice: voice.value };
      return {
        config: phases
          ? {
              profileId: 'modular',
              fixedConfig: {
                stt: { model: phases.stt.value },
                llm: { model: phases.llm.value },
                tts: { model: phases.tts.value },
              },
              mutableConfig,
            }
          : {
              profileId: liveProfileId,
              fixedConfig: { backendModel: backendModel?.value ?? liveBackendModels[0] },
              mutableConfig,
            },
        secretChanges,
      };
    },
    clearPassword() {
      password.value = '';
      if (keyAction.value === 'replace') keyAction.value = 'keep';
      password.disabled = true;
    },
    saved(status: 'present' | 'missing' | undefined) {
      keyStatus.textContent = status === 'present' ? labels.saved : labels.missing;
      notice.textContent = '';
    },
    invalid() {
      notice.textContent = labels.invalid;
    },
  };
}

const runtime = (window as Window & { voiceSettingsEditor?: EditorRuntime }).voiceSettingsEditor;
const root = document.getElementById('settings');
if (runtime && root) {
  let editor: ReturnType<typeof render> | undefined;
  runtime.onMessage((message) => {
    if (
      message.type === 'init' &&
      message.payload.pluginId === 'pipecat' &&
      (message.payload.values.profileId === 'modular' ||
        message.payload.values.profileId === liveProfileId ||
        message.payload.values.profileId === undefined)
    ) {
      editor = render(root, message.payload);
    } else if (message.type === 'collect' && editor) {
      try {
        runtime.send({ type: 'candidate', payload: editor.collect() });
      } finally {
        editor.clearPassword();
      }
    } else if (message.type === 'saved') {
      editor?.saved(message.payload.secretStatus[modularProvider]);
    } else if (message.type === 'validationFailed') {
      editor?.invalid();
    }
  });
}
