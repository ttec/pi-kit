import type { VoiceSettingsFrameMessage, VoiceSettingsHostMessage } from '@pi-kit/protocol';
import {
  liveBackendModels,
  liveLanguages,
  liveModel,
  liveProfileId,
  liveVoicesByLanguage,
  type LiveLanguage,
} from '../live/config-options';
import {
  realtimeDefaultServerVad,
  realtimeMaxOutputTokens,
  realtimeModels,
  realtimeNoiseReduction,
  realtimeProfileId,
  realtimeSemanticEagerness,
  realtimeTranscriptionModels,
  realtimeTurnDetection,
  realtimeVoices,
} from '../realtime/config-options';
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
    realtimeTitle: 'OpenAI Realtime voice profile',
    transcriptionModel: 'Transcription model',
    outputLimit: 'Max Tokens',
    unlimited: 'Unlimited',
    custom: 'Custom',
    tokensPerResponse: 'Tokens per response',
    noiseReduction: 'Noise reduction',
    noiseOptions: { off: 'Off', near_field: 'Headset or close microphone', far_field: 'Room microphone' },
    turnDetection: 'Automatic turn detection',
    turnOptions: { semantic_vad: 'By context', server_vad: 'By pauses' },
    eagerness: 'Turn detection eagerness',
    eagernessOptions: { auto: 'Automatic', low: 'Patient', medium: 'Balanced', high: 'Quick' },
    threshold: 'Speech detection threshold',
    prefixPadding: 'Audio before speech (ms)',
    silenceDuration: 'Silence to end speech (ms)',
    idleTimeout: 'Idle timeout (ms)',
    languageCode: 'Two-letter language code',
    backendModel: 'Client delegation model',
    stt: 'Speech recognition',
    llm: 'Language model',
    tts: 'Speech synthesis',
    model: 'Model',
    provider: 'Provider',
    voice: 'Voice',
    language: 'Conversation language',
    appLanguage: 'Use app language',
    automaticVoice: 'Automatic for the selected language',
    liveLanguages: 'These languages have voices listed in the GPT-Live guide.',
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
    realtimeTitle: 'OpenAI-Realtime-Sprachprofil',
    transcriptionModel: 'Transkriptionsmodell',
    outputLimit: 'Max Tokens',
    unlimited: 'Unbegrenzt',
    custom: 'Benutzerdefiniert',
    tokensPerResponse: 'Tokens pro Antwort',
    noiseReduction: 'Rauschunterdrückung',
    noiseOptions: { off: 'Aus', near_field: 'Headset oder nahes Mikrofon', far_field: 'Raummikrofon' },
    turnDetection: 'Automatische Sprecherwechsel-Erkennung',
    turnOptions: { semantic_vad: 'Nach Gesprächsinhalt', server_vad: 'Nach Sprechpausen' },
    eagerness: 'Geduld beim Sprecherwechsel',
    eagernessOptions: { auto: 'Automatisch', low: 'Geduldig', medium: 'Ausgewogen', high: 'Schnell' },
    threshold: 'Erkennungsschwelle für Sprache',
    prefixPadding: 'Audiovorlauf vor Sprache (ms)',
    silenceDuration: 'Pausendauer bis zum Sprechende (ms)',
    idleTimeout: 'Leerlauf-Timeout (ms)',
    languageCode: 'Zweistelliger Sprachcode',
    backendModel: 'Modell für delegierte Anfragen',
    stt: 'Spracherkennung',
    llm: 'Sprachmodell',
    tts: 'Sprachausgabe',
    model: 'Modell',
    provider: 'Anbieter',
    voice: 'Stimme',
    language: 'Gesprächssprache',
    appLanguage: 'App-Sprache verwenden',
    automaticVoice: 'Automatisch für die gewählte Sprache',
    liveLanguages: 'Für diese Sprachen führt OpenAI im GPT-Live-Leitfaden Stimmen auf.',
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

function labeled(parent: HTMLElement, title: string, input: HTMLElement): HTMLLabelElement {
  const label = document.createElement('label');
  label.append(title, input);
  parent.append(label);
  return label;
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

function renderRealtimeOptions(root: HTMLElement, init: Init) {
  const labels = copy[init.uiLanguage];
  const saved = init.values.mutableConfig;
  const transcription = select(root, labels.transcriptionModel, realtimeTranscriptionModels, saved?.transcriptionModel);
  const limitMode = select(
    root,
    labels.outputLimit,
    ['unlimited', 'custom'],
    typeof saved?.maxOutputTokens === 'number' ? 'custom' : 'unlimited',
    { unlimited: labels.unlimited, custom: labels.custom },
  );
  const outputLimit = document.createElement('input');
  outputLimit.type = 'range';
  outputLimit.min = '1';
  outputLimit.max = String(realtimeMaxOutputTokens);
  outputLimit.step = '1';
  outputLimit.value = typeof saved?.maxOutputTokens === 'number' ? String(saved.maxOutputTokens) : outputLimit.max;
  const outputLabel = labeled(root, labels.tokensPerResponse, outputLimit);
  const outputValue = document.createElement('output');
  outputValue.value = outputLimit.value;
  outputLabel.append(outputValue);
  outputLimit.addEventListener('input', () => (outputValue.value = outputLimit.value));
  const showOutputLimit = () => (outputLabel.hidden = limitMode.value !== 'custom');
  limitMode.addEventListener('change', showOutputLimit);
  showOutputLimit();

  const noise = select(root, labels.noiseReduction, realtimeNoiseReduction, saved?.noiseReduction, labels.noiseOptions);
  const turn = select(root, labels.turnDetection, realtimeTurnDetection, saved?.turnDetection, labels.turnOptions);
  const semantic = document.createElement('section');
  root.append(semantic);
  const eagerness = select(
    semantic,
    labels.eagerness,
    realtimeSemanticEagerness,
    saved?.semanticVadEagerness,
    labels.eagernessOptions,
  );
  const server = document.createElement('section');
  root.append(server);
  const numeric = (label: string, value: unknown, minimum: number, maximum?: number, step = 1) => {
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(minimum);
    if (maximum !== undefined) input.max = String(maximum);
    input.step = String(step);
    input.value = typeof value === 'number' ? String(value) : '';
    labeled(server, label, input);
    return input;
  };
  const defaults = realtimeDefaultServerVad;
  const threshold = numeric(labels.threshold, saved?.serverVadThreshold ?? defaults.serverVadThreshold, 0, 1, 0.01);
  const prefix = numeric(labels.prefixPadding, saved?.serverVadPrefixPaddingMs ?? defaults.serverVadPrefixPaddingMs, 0);
  const silence = numeric(
    labels.silenceDuration,
    saved?.serverVadSilenceDurationMs ?? defaults.serverVadSilenceDurationMs,
    0,
  );
  const timeout = numeric(labels.idleTimeout, saved?.serverVadIdleTimeoutMs, 5000, 30000);
  timeout.placeholder = labels.noiseOptions.off;
  const showTurnOptions = () => {
    semantic.hidden = turn.value !== 'semantic_vad';
    server.hidden = turn.value !== 'server_vad';
  };
  turn.addEventListener('change', showTurnOptions);
  showTurnOptions();
  return () => ({
    transcriptionModel: transcription.value,
    maxOutputTokens: limitMode.value === 'custom' ? outputLimit.valueAsNumber : 'inf',
    noiseReduction: noise.value,
    turnDetection: turn.value,
    semanticVadEagerness: eagerness.value,
    serverVadThreshold: threshold.valueAsNumber,
    serverVadPrefixPaddingMs: prefix.valueAsNumber,
    serverVadSilenceDurationMs: silence.valueAsNumber,
    serverVadIdleTimeoutMs: timeout.value ? timeout.valueAsNumber : null,
  });
}

function render(root: HTMLElement, init: Init) {
  const labels = copy[init.uiLanguage];
  const isSavedChat = init.scope === 'voiceChat' && init.mode === 'edit';
  const live = init.values.profileId === liveProfileId;
  const realtime = init.values.profileId === realtimeProfileId;
  const profileDefaults = init.scope === 'pluginDefaults';
  const languageLabels: Record<LiveLanguage, string> = {
    en: 'English',
    de: 'Deutsch',
    pt: 'Português',
    fr: 'Français',
    hi: 'हिन्दी',
    ja: '日本語',
    ko: '한국어',
  };
  root.replaceChildren();
  appendText(root, 'h1', realtime ? labels.realtimeTitle : live ? labels.liveTitle : labels.title);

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
  let realtimeModel: HTMLSelectElement | undefined;
  if (realtime) {
    appendText(root, 'p', `${labels.provider}: OpenAI`);
    realtimeModel = select(root, labels.model, realtimeModels, init.values.fixedConfig?.model);
    realtimeModel.disabled = isSavedChat;
  } else if (live) {
    appendText(root, 'p', `${labels.provider}: OpenAI · ${liveModel}`);
    backendModel = select(root, labels.backendModel, liveBackendModels, init.values.fixedConfig?.backendModel);
    backendModel.disabled = isSavedChat;
  } else {
    phases = { stt: phaseModel('stt'), llm: phaseModel('llm'), tts: phaseModel('tts') };
  }
  const languages = live ? liveLanguages : modularLanguages;
  const language = realtime
    ? document.createElement('input')
    : select(
        root,
        labels.language,
        profileDefaults ? ['app', ...languages] : languages,
        init.values.mutableConfig?.language ?? (profileDefaults ? 'app' : init.uiLanguage),
        { ...languageLabels, app: labels.appLanguage },
      );
  if (language instanceof HTMLInputElement) {
    language.maxLength = 2;
    language.pattern = '[A-Za-z]{2}';
    language.placeholder = profileDefaults ? labels.appLanguage : init.uiLanguage;
    language.title = labels.languageCode;
    const saved = init.values.mutableConfig?.language;
    language.value = typeof saved === 'string' ? saved : profileDefaults ? '' : init.uiLanguage;
    labeled(root, labels.language, language);
  }
  const voiceOptions = (): readonly string[] => {
    const followsApp = language.value === 'app';
    if (realtime) return realtimeVoices;
    if (!live) return followsApp ? ['', ...modularVoices] : modularVoices;
    return followsApp
      ? ['', ...liveLanguages.flatMap((value) => liveVoicesByLanguage[value])]
      : liveVoicesByLanguage[language.value as LiveLanguage];
  };
  const voiceLabel = { '': labels.automaticVoice };
  const voice = select(root, labels.voice, voiceOptions(), init.values.mutableConfig?.voice, voiceLabel);
  if (live) appendText(root, 'p', labels.liveLanguages);
  if (!realtime) {
    language.addEventListener('change', () => {
      const selectedVoice = voice.value;
      const options = voiceOptions();
      voice.replaceChildren(...options.map((value) => new Option(value || labels.automaticVoice, value)));
      if (options.includes(selectedVoice)) voice.value = selectedVoice;
    });
  }
  const realtimeOptions = realtime ? renderRealtimeOptions(root, init) : undefined;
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
    if (init.mode !== 'create') keyAction.add(new Option(labels.clear, 'clear'));
    labeled(root, labels.key, keyAction);
    labeled(root, labels.replace, password);
    keyAction.addEventListener('change', () => {
      password.disabled = keyAction.value !== 'replace';
      if (password.disabled) password.value = '';
    });
  }

  return {
    collect(): Candidate {
      const secretChanges: Candidate['secretChanges'] = { [modularProvider]: { action: 'keep' } };
      if (keyAction.value === 'replace') {
        // The frame requires a nonempty string; the host rejects a blank replacement without changing any key.
        secretChanges[modularProvider] = { action: 'replace', value: password.value || ' ' };
      }
      if (keyAction.value === 'clear') secretChanges[modularProvider] = { action: 'clear' };
      const fixedConfig = isSavedChat
        ? init.values.fixedConfig
        : phases
          ? {
              stt: { model: phases.stt.value },
              llm: { model: phases.llm.value },
              tts: { model: phases.tts.value },
            }
          : realtimeModel
            ? { model: realtimeModel.value }
            : { backendModel: backendModel?.value ?? liveBackendModels[0] };
      const languageValue = language.value.trim().toLowerCase();
      return {
        config: {
          profileId: realtime ? realtimeProfileId : live ? liveProfileId : 'modular',
          fixedConfig,
          mutableConfig: {
            ...(languageValue && languageValue !== 'app' ? { language: languageValue } : {}),
            ...(voice.value ? { voice: voice.value } : {}),
            ...realtimeOptions?.(),
          },
        },
        secretChanges,
      };
    },
    clearPassword() {
      password.value = '';
    },
    saved(status: 'present' | 'missing' | undefined) {
      keyStatus.textContent = status === 'present' ? labels.saved : labels.missing;
      notice.textContent = '';
    },
    invalid(requiredCredential: boolean) {
      notice.textContent = requiredCredential ? '' : labels.invalid;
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
        message.payload.values.profileId === realtimeProfileId ||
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
      editor?.invalid(message.payload.fieldErrors.some(({ code }) => code === 'REQUIRED_CREDENTIAL'));
    }
  });
}
