import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ApiClient, unwrap, voiceCatalogList } from '@pi-kit/api';
import { EnvironmentsStore } from '@pi-kit/data-access';
import { Language, TranslocoPipe } from '@pi-kit/i18n';
import { VoiceCatalogPageSchema, type VoiceCatalogProfile, type VoicePluginPolicy } from '@pi-kit/protocol';
import {
  VoiceHostPreferencesEditor,
  VoicePluginDialog,
  VoiceSettingsSources,
  type VoiceSettingsSource,
} from '@pi-kit/settings/api';

@Component({
  selector: 'pk-voice-threads-section',
  imports: [TranslocoPipe, VoiceHostPreferencesEditor, VoicePluginDialog],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="pk-group" [attr.aria-label]="'settings.voiceThreads.title' | transloco">
      @if (phase() === 'loading') {
        <p role="status">{{ 'settings.voiceEditor.loading' | transloco }}</p>
      } @else if (phase() === 'unavailable') {
        <p role="status">{{ 'shell.voiceSetup.catalogUnavailable' | transloco }}</p>
        <button class="btn btn-sm" type="button" (click)="load()">{{ 'shell.voiceSetup.refresh' | transloco }}</button>
      } @else {
        @if (retentionDays(); as days) {
          <h3 class="font-semibold">{{ 'settings.voiceThreads.generalDefaults' | transloco }}</h3>
          <pk-voice-host-preferences
            [scope]="{ kind: 'defaults' }"
            [preferences]="{ retentionDays: days }"
            (saved)="load()"
          />
        }
        @for (plugin of plugins(); track plugin.id) {
          <section class="mt-4 grid gap-2">
            <h3 class="font-semibold">{{ plugin.id === 'pipecat' ? 'Pipecat' : plugin.id }}</h3>
            @if (pluginPolicies()[plugin.id]; as policy) {
              <pk-voice-host-preferences
                [scope]="{ kind: 'plugin', pluginId: plugin.id }"
                [preferences]="{
                  inactivity: policy.inactivityDisabled ? 'off' : policy.inactivitySeconds,
                  countdownSeconds: policy.countdownSeconds,
                }"
                [effectivePolicy]="policy"
                (saved)="load()"
              />
            }
            <h4 class="font-medium">{{ 'settings.voiceThreads.modules' | transloco }}</h4>
            <ul class="space-y-2">
              @for (profile of plugin.profiles; track profileKey(profile)) {
                <li class="grid gap-1">
                  <span>{{
                    plugin.id === 'pipecat' ? profileLabel(profile).replace('Pipecat ', '') : profile.profileId
                  }}</span>
                  @if (profile.missingCredential) {
                    <span class="text-sm text-warning">{{
                      'settings.voiceThreads.missingCredential' | transloco
                    }}</span>
                  }
                  <button
                    class="btn btn-sm justify-self-start"
                    type="button"
                    [disabled]="opening()"
                    [attr.aria-label]="('shell.voiceSetup.editDefaults' | transloco) + ' · ' + profileLabel(profile)"
                    (click)="open(profile)"
                  >
                    {{ 'shell.voiceSetup.editDefaults' | transloco }}
                  </button>
                </li>
              }
            </ul>
          </section>
        } @empty {
          <p>{{ 'shell.voiceSetup.noProfiles' | transloco }}</p>
        }
      }
      @if (failed()) {
        <p role="alert">{{ 'shell.voiceSetup.defaultsFailed' | transloco }}</p>
      }
    </section>
    @if (source(); as editor) {
      <pk-voice-plugin-dialog [source]="editor" (closed)="source.set(undefined); load()" />
    }
  `,
})
export class VoiceThreadsSection {
  private readonly api = inject(ApiClient);
  private readonly environments = inject(EnvironmentsStore);
  private readonly language = inject(Language);
  private readonly settings = inject(VoiceSettingsSources);
  private readonly lifetime = new AbortController();
  protected readonly profiles = signal<readonly VoiceCatalogProfile[]>([]);
  protected readonly retentionDays = signal<number | undefined>(undefined);
  protected readonly pluginPolicies = signal<Readonly<Record<string, VoicePluginPolicy>>>({});
  protected readonly plugins = computed(() => {
    const byPlugin = new Map<string, VoiceCatalogProfile[]>();
    for (const profile of this.profiles()) {
      const profiles = byPlugin.get(profile.pluginId) ?? [];
      profiles.push(profile);
      byPlugin.set(profile.pluginId, profiles);
    }
    return [...byPlugin].map(([id, profiles]) => ({ id, profiles }));
  });
  protected readonly phase = signal<'loading' | 'ready' | 'unavailable'>('loading');
  protected readonly source = signal<VoiceSettingsSource | undefined>(undefined);
  protected readonly opening = signal(false);
  protected readonly failed = signal(false);

  constructor() {
    inject(DestroyRef).onDestroy(() => this.lifetime.abort());
    void this.load();
  }

  protected profileKey({ pluginId, profileId, configSchemaVersion }: VoiceCatalogProfile): string {
    return JSON.stringify([pluginId, profileId, configSchemaVersion]);
  }

  protected profileLabel(profile: VoiceCatalogProfile): string {
    if (profile.pluginId === 'pipecat') {
      if (profile.profileId === 'modular') return this.language.t('shell.voiceSetup.modular');
      if (profile.profileId === 'gpt-live') return this.language.t('shell.voiceSetup.gptLive');
      if (profile.profileId === 'openai-realtime') return this.language.t('shell.voiceSetup.realtime');
    }
    return profile.pluginId + ' · ' + profile.profileId;
  }

  protected async load(): Promise<void> {
    this.phase.set('loading');
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)]);
    try {
      const page = VoiceCatalogPageSchema.parse(
        await unwrap(voiceCatalogList({ client: this.api.client, body: {}, signal })),
      );
      signal.throwIfAborted();
      this.profiles.set(page.profiles);
      this.retentionDays.set(page.retentionDays);
      this.pluginPolicies.set(page.pluginPolicies ?? {});
      this.phase.set('ready');
    } catch {
      if (!this.lifetime.signal.aborted) this.phase.set('unavailable');
    }
  }

  protected async open(profile: VoiceCatalogProfile): Promise<void> {
    if (this.opening() || this.source()) return;
    const instanceId = this.environments.ownerId();
    this.failed.set(false);
    this.opening.set(true);
    try {
      if (!instanceId) throw new Error('The local instance is unavailable.');
      const editor = await this.settings.open({
        kind: 'defaults',
        pluginId: profile.pluginId,
        profileId: profile.profileId,
        configSchemaVersion: profile.configSchemaVersion,
        instanceId,
        uiLanguage: this.language.code(),
      });
      if (this.lifetime.signal.aborted) void editor.close?.().catch(() => undefined);
      else this.source.set(editor);
    } catch {
      if (!this.lifetime.signal.aborted) this.failed.set(true);
    } finally {
      this.opening.set(false);
    }
  }
}
