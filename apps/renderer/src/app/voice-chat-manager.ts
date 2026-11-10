import { CdkTrapFocus } from '@angular/cdk/a11y';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { ApiClient, audioSessionPair, unwrap } from '@pi-kit/api';
import { EnvironmentsStore } from '@pi-kit/data-access';
import { Language, TranslocoPipe } from '@pi-kit/i18n';
import {
  VoiceAudioPairRequestSchema,
  VoiceSidecarPairedConnectionSchema,
  type VoiceCatalogProfile,
  type ProjectRef,
  type VoiceChatRef,
} from '@pi-kit/protocol';
import { VoicePluginDialog, VoiceSettingsSources, type VoiceSettingsSource } from '@pi-kit/settings/api';
import { ThreadsStore } from '@pi-kit/threads/api';
import { VoiceShell } from './voice-shell';
import { VoiceShellCatalog } from './voice-shell-catalog';

@Component({
  selector: 'pk-voice-chat-manager',
  imports: [CdkTrapFocus, TranslocoPipe, VoicePluginDialog],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (source(); as editor) {
      <pk-voice-plugin-dialog [source]="editor" (closed)="closed.emit()" />
    } @else {
      <div class="pk-wf">
        <div class="pk-backdrop"></div>
        <div
          class="win wide"
          role="dialog"
          aria-modal="true"
          aria-labelledby="voice-setup-title"
          tabindex="-1"
          cdkTrapFocus
          [cdkTrapFocusAutoCapture]="true"
          (keydown.escape)="$event.stopPropagation(); closed.emit()"
        >
          <div class="head">
            <h2 id="voice-setup-title">
              {{ (entry().kind === 'list' ? 'shell.voiceSetup.title' : 'shell.voiceSetup.create') | transloco }}
            </h2>
          </div>
          <div class="body space-y-4">
            @if (entry().kind === 'list') {
              @if (catalog.phase() === 'unavailable') {
                <p role="status">{{ 'shell.voiceSetup.catalogUnavailable' | transloco }}</p>
                <button class="btn btn-sm" type="button" (click)="catalog.refresh()">
                  {{ 'shell.voiceSetup.refresh' | transloco }}
                </button>
              }
              <ul class="space-y-1">
                @for (
                  thread of entries();
                  track thread.voiceChatRef.instanceId + '/' + thread.voiceChatRef.voiceChatId
                ) {
                  <li>
                    <button
                      type="button"
                      class="pk-thread w-full text-left"
                      [disabled]="!thread.available"
                      (click)="openThread(thread.voiceChatRef)"
                    >
                      <span class="title">{{ thread.title }}</span>
                      <span class="sum"
                        ><span class="txt">{{ thread.profileLabel }}</span></span
                      >
                    </button>
                  </li>
                } @empty {
                  <li class="text-sm text-muted">{{ 'chat.voiceConversationView.controls.noThreads' | transloco }}</li>
                }
              </ul>
            }
            <section class="space-y-2">
              <h3 class="font-semibold">{{ 'shell.voiceSetup.sidecar' | transloco }}</h3>
              @if (catalog.paired()) {
                <p role="status">{{ 'shell.voiceSetup.paired' | transloco }}</p>
              } @else {
                <p>{{ 'shell.voiceSetup.instructions' | transloco }}</p>
                <code>python -m voice_transport --profiles</code>
                <form class="space-y-2" (submit)="$event.preventDefault(); pair(bundle)">
                  <label class="block" for="voice-pairing-bundle">{{
                    'shell.voiceSetup.pairingBundle' | transloco
                  }}</label>
                  <input
                    #bundle
                    class="input w-full"
                    id="voice-pairing-bundle"
                    type="password"
                    spellcheck="false"
                    autocomplete="off"
                    maxlength="4096"
                    required
                  />
                  <button class="btn btn-sm" type="submit" [disabled]="busy()">
                    {{ 'shell.voiceSetup.pair' | transloco }}
                  </button>
                </form>
              }
            </section>
            @if (entry().kind === 'create') {
              <section class="space-y-2">
                @if (catalog.phase() === 'unavailable') {
                  <p>{{ 'shell.voiceSetup.catalogUnavailable' | transloco }}</p>
                  <button class="btn btn-sm" type="button" (click)="catalog.refresh()">
                    {{ 'shell.voiceSetup.refresh' | transloco }}
                  </button>
                } @else if (!catalog.profiles().length) {
                  <p>{{ 'shell.voiceSetup.noProfiles' | transloco }}</p>
                } @else {
                  <form
                    class="space-y-2"
                    (submit)="
                      $event.preventDefault(); create(title.value, project.value, profile.value, defaults.checked)
                    "
                  >
                    <label class="block" for="new-voice-title">{{ 'shell.voiceSetup.chatTitle' | transloco }}</label>
                    <input #title cdkFocusInitial class="input w-full" id="new-voice-title" maxlength="256" required />
                    <label class="block" for="new-voice-project">{{ 'shell.voiceSetup.project' | transloco }}</label>
                    <select #project class="select w-full" id="new-voice-project" required>
                      <option value="">{{ 'shell.voiceSetup.selectProject' | transloco }}</option>
                      @for (option of projects(); track projectKey(option)) {
                        <option [value]="projectKey(option)" [selected]="projectKey(option) === currentProject()">
                          {{ option.name }}
                        </option>
                      }
                    </select>
                    <label class="block" for="new-voice-profile">{{ 'shell.voiceSetup.profile' | transloco }}</label>
                    <select #profile class="select w-full" id="new-voice-profile" required>
                      @for (option of catalog.profiles(); track profileKey(option)) {
                        <option [value]="profileKey(option)">{{ catalog.profileLabel(option) }}</option>
                      }
                    </select>
                    <label class="flex items-center gap-2">
                      <input #defaults class="checkbox checkbox-sm" type="checkbox" />
                      {{ 'shell.voiceSetup.useDefaults' | transloco }}
                    </label>
                    <button class="btn btn-sm btn-primary" type="submit" [disabled]="busy() || !projects().length">
                      {{ 'shell.voiceSetup.configure' | transloco }}
                    </button>
                    <button class="btn btn-sm" type="button" [disabled]="busy()" (click)="openDefaults(profile.value)">
                      {{ 'shell.voiceSetup.editDefaults' | transloco }}
                    </button>
                  </form>
                }
              </section>
            }
            @if (issue(); as message) {
              <p role="alert" class="text-error">{{ message | transloco }}</p>
            }
          </div>
          <div class="foot">
            <button class="btn btn-sm" type="button" (click)="closed.emit()">
              {{ 'shell.voiceSetup.close' | transloco }}
            </button>
          </div>
        </div>
      </div>
    }
  `,
})
export class VoiceChatManager {
  readonly entry = input.required<{ kind: 'list' | 'create'; project?: ProjectRef }>();
  readonly opened = output<void>();
  readonly closed = output<void>();
  protected readonly catalog = inject(VoiceShellCatalog);
  private readonly api = inject(ApiClient);
  private readonly threads = inject(ThreadsStore);
  private readonly voice = inject(VoiceShell);
  private readonly settings = inject(VoiceSettingsSources);
  private readonly language = inject(Language);
  private readonly environments = inject(EnvironmentsStore);
  private readonly lifetime = new AbortController();
  protected readonly projects = computed(() => {
    const owner = this.environments.ownerId();
    return this.threads.workspaces().flatMap((entry) => {
      const instanceId = entry.instanceId ?? owner;
      return entry.hidden || !instanceId ? [] : [{ cwd: entry.cwd, name: entry.name, instanceId }];
    });
  });
  protected readonly entries = this.voice.entries;
  protected readonly currentProject = computed(() => {
    const selected = this.entry().project ?? this.projects().find((entry) => entry.cwd === this.threads.workspace());
    return selected ? this.projectKey(selected) : '';
  });

  protected projectKey(project: ProjectRef): string {
    return JSON.stringify([project.instanceId, project.cwd]);
  }

  protected openThread(ref: VoiceChatRef): void {
    this.voice.openVoiceChat(ref);
    this.opened.emit();
    this.closed.emit();
  }
  protected readonly source = signal<VoiceSettingsSource | undefined>(undefined);
  protected readonly busy = signal(false);
  protected readonly issue = signal<string | undefined>(undefined);

  constructor() {
    inject(DestroyRef).onDestroy(() => this.lifetime.abort());
    void this.catalog.refresh();
  }

  protected profileKey(profile: VoiceCatalogProfile): string {
    return JSON.stringify([profile.pluginId, profile.profileId, profile.configSchemaVersion]);
  }

  protected async pair(field: HTMLInputElement): Promise<void> {
    if (this.busy()) return;
    const value = field.value;
    field.value = '';
    this.issue.set(undefined);
    this.busy.set(true);
    try {
      const body = VoiceAudioPairRequestSchema.parse(JSON.parse(value));
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]);
      VoiceSidecarPairedConnectionSchema.parse(
        await unwrap(audioSessionPair({ client: this.api.client, body, signal })),
      );
      signal.throwIfAborted();
      this.catalog.paired.set(true);
      void this.catalog.refresh();
    } catch {
      if (!this.lifetime.signal.aborted) this.issue.set('shell.voiceSetup.pairFailed');
    } finally {
      this.busy.set(false);
    }
  }

  protected async create(
    title: string,
    selectedProject: string,
    selectedProfile: string,
    useDefaults: boolean,
  ): Promise<void> {
    if (this.busy()) return;
    const project = this.projects().find((entry) => this.projectKey(entry) === selectedProject);
    const profile = this.catalog.profiles().find((entry) => this.profileKey(entry) === selectedProfile);
    if (!project || !profile || !title.trim()) return;
    this.issue.set(undefined);
    this.busy.set(true);
    try {
      const source = await this.settings.open(
        {
          kind: 'create',
          projectRef: { instanceId: project.instanceId, cwd: project.cwd },
          title: title.trim(),
          ...profile,
          uiLanguage: this.language.code(),
          useDefaults,
        },
        ({ voiceChatRef }) => {
          if (voiceChatRef && !this.lifetime.signal.aborted) {
            this.voice.openVoiceChat(voiceChatRef);
            this.opened.emit();
            void this.catalog.refresh();
          }
        },
      );
      if (this.lifetime.signal.aborted) void source.close?.().catch(() => undefined);
      else this.source.set(source);
    } catch {
      if (!this.lifetime.signal.aborted) this.issue.set('shell.voiceSetup.createFailed');
    } finally {
      this.busy.set(false);
    }
  }
  protected async openDefaults(selectedProfile: string): Promise<void> {
    if (this.busy()) return;
    const instanceId = this.environments.ownerId();
    const profile = this.catalog.profiles().find((entry) => this.profileKey(entry) === selectedProfile);
    if (!instanceId || !profile) return;
    this.issue.set(undefined);
    this.busy.set(true);
    try {
      const source = await this.settings.open(
        {
          kind: 'defaults',
          instanceId,
          ...profile,
          uiLanguage: this.language.code(),
        },
        () => void this.catalog.refresh(),
      );
      if (this.lifetime.signal.aborted) void source.close?.().catch(() => undefined);
      else this.source.set(source);
    } catch {
      if (!this.lifetime.signal.aborted) this.issue.set('shell.voiceSetup.defaultsFailed');
    } finally {
      this.busy.set(false);
    }
  }
}
