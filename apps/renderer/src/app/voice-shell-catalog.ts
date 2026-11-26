import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { ApiClient, unwrap, voiceCatalogList } from '@pi-kit/api';
import { Language } from '@pi-kit/i18n';
import {
  VoiceCatalogPageSchema,
  type VoiceCatalogChat,
  type VoiceCatalogProfile,
  type VoiceChatRef,
} from '@pi-kit/protocol';
import type { VoiceConversationDetails } from '@pi-kit/chat/feature-voice';

const pipecatModules: Readonly<Record<string, string>> = {
  modular: 'Modular',
  'gpt-live': 'GPT-Live',
  'openai-realtime': 'OpenAI Realtime',
};

@Injectable({ providedIn: 'root' })
export class VoiceShellCatalog {
  private readonly api = inject(ApiClient);
  private readonly language = inject(Language);
  private readonly lifetime = new AbortController();
  private request?: AbortController;
  readonly chats = signal<readonly VoiceCatalogChat[]>([]);
  readonly profiles = signal<readonly VoiceCatalogProfile[]>([]);
  readonly paired = signal(false);
  readonly phase = signal<'loading' | 'ready' | 'unavailable'>('loading');

  constructor() {
    inject(DestroyRef).onDestroy(() => this.lifetime.abort());
  }

  profileLabel(profile: VoiceCatalogProfile): string {
    if (profile.pluginId === 'pipecat') {
      if (profile.profileId === 'modular') return this.language.t('shell.voiceSetup.modular');
      if (profile.profileId === 'gpt-live') return this.language.t('shell.voiceSetup.gptLive');
      if (profile.profileId === 'openai-realtime') return this.language.t('shell.voiceSetup.realtime');
    }
    return profile.pluginId + ' · ' + profile.profileId;
  }

  details(ref: VoiceChatRef): VoiceConversationDetails | undefined {
    const row = this.chats().find(
      ({ voiceChatRef }) => voiceChatRef.instanceId === ref.instanceId && voiceChatRef.voiceChatId === ref.voiceChatId,
    );
    if (!row) return undefined;
    const fixedFields: VoiceConversationDetails['fixedFields'][number][] = [];
    const metadata = row.modelMetadata;
    if (metadata) {
      const t = this.language.t;
      if (metadata.voiceModel) {
        fixedFields.push({ label: t('chat.voiceConversationView.composer.voiceModel'), value: metadata.voiceModel });
      }
      fixedFields.push({
        label: t(
          metadata.voiceModel
            ? 'chat.voiceConversationView.composer.reasoningModel'
            : 'chat.voiceConversationView.composer.model',
        ),
        value: metadata.model,
      });
      if (metadata.reasoningEffort) {
        fixedFields.push({
          label: t('chat.voiceConversationView.composer.effort'),
          value: t('chat.voiceConversationView.composer.efforts.' + metadata.reasoningEffort),
        });
      }
    }
    return {
      title: row.title,
      profile: this.profileLabel(row),
      pluginName: row.pluginId === 'pipecat' ? 'Pipecat' : row.pluginId,
      moduleName: (row.pluginId === 'pipecat' && pipecatModules[row.profileId]) || row.profileId,
      hasPriorSession: row.status !== 'inactive',
      canStart: row.profileAvailable && this.paired(),
      fixedFields,
      nextSessionPolicy: row.nextSessionPolicy,
      hostPreferences: row.hostPreferences,
      retentionDays: row.retentionDays,
      ...(row.pluginId === 'pipecat' && row.profileId === 'gpt-live' ? { durationBilling: true } : {}),
    };
  }

  async refresh(): Promise<boolean> {
    this.request?.abort();
    const request = (this.request = new AbortController());
    const signal = AbortSignal.any([this.lifetime.signal, request.signal, AbortSignal.timeout(10_000)]);
    try {
      let after: string | undefined;
      const chats: VoiceCatalogChat[] = [];
      do {
        const page = VoiceCatalogPageSchema.parse(
          await unwrap(voiceCatalogList({ client: this.api.client, body: { after }, signal })),
        );
        signal.throwIfAborted();
        if (page.next && after && page.next <= after) throw new Error('Invalid voice catalog position.');
        if (!after) {
          this.profiles.set(page.profiles);
          this.paired.set(page.paired);
        }
        chats.push(...page.chats);
        after = page.next;
      } while (after);
      this.chats.set(chats);
      this.phase.set('ready');
      return true;
    } catch {
      if (!request.signal.aborted && !this.lifetime.signal.aborted) this.phase.set('unavailable');
      return false;
    }
  }
}
