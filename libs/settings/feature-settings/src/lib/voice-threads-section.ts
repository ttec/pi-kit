import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { ApiClient, unwrap, voiceCatalogList } from '@pi-kit/api';
import { EnvironmentsStore } from '@pi-kit/data-access';
import { Language, TranslocoPipe } from '@pi-kit/i18n';
import { VoiceCatalogPageSchema, type VoiceCatalogProfile } from '@pi-kit/protocol';
import { VoicePluginDialog, VoiceSettingsSources, type VoiceSettingsSource } from '@pi-kit/settings/api';

@Component({
  selector: 'pk-voice-threads-section',
  imports: [TranslocoPipe, VoicePluginDialog],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="pk-group" [attr.aria-label]="'settings.voiceThreads.title' | transloco">
      @if (phase() === 'loading') {
        <p role="status">{{ 'settings.voiceEditor.loading' | transloco }}</p>
      } @else if (phase() === 'unavailable') {
        <p role="status">{{ 'shell.voiceSetup.catalogUnavailable' | transloco }}</p>
        <button class="btn btn-sm" type="button" (click)="load()">{{ 'shell.voiceSetup.refresh' | transloco }}</button>
      } @else {
        <ul class="space-y-2">
          @for (profile of profiles(); track profileKey(profile)) {
            <li>
              <button
                class="btn btn-sm"
                type="button"
                [attr.aria-label]="('shell.voiceSetup.editDefaults' | transloco) + ' · ' + profileLabel(profile)"
                [disabled]="opening()"
                (click)="open(profile)"
              >
                {{ profileLabel(profile) }}
              </button>
            </li>
          } @empty {
            <li>{{ 'shell.voiceSetup.noProfiles' | transloco }}</li>
          }
        </ul>
      }
      @if (failed()) {
        <p role="alert">{{ 'shell.voiceSetup.defaultsFailed' | transloco }}</p>
      }
    </section>
    @if (source(); as editor) {
      <pk-voice-plugin-dialog [source]="editor" (closed)="source.set(undefined)" />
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
        ...profile,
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
