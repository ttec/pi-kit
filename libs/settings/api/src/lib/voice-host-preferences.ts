import { ChangeDetectionStrategy, Component, inject, input, linkedSignal, output, signal } from '@angular/core';
import { ApiClient, unwrap, voiceCatalogUpdatePreferences } from '@pi-kit/api';
import { TranslocoPipe } from '@pi-kit/i18n';
import {
  VoiceCatalogPreferencesSchema,
  type VoiceChatRef,
  type VoiceHostPreferences,
  type VoicePluginPolicy,
} from '@pi-kit/protocol';

type Scope = { kind: 'defaults' } | { kind: 'plugin'; pluginId: string } | { kind: 'chat'; voiceChatRef: VoiceChatRef };

@Component({
  selector: 'pk-voice-host-preferences',
  imports: [TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="grid gap-2" (submit)="$event.preventDefault(); save(days.value, wait.value, response.value)">
      <label class="grid gap-1" [hidden]="scope().kind === 'plugin'">
        <span>{{ 'settings.voiceThreads.retention' | transloco }}</span>
        <input
          #days
          class="input input-sm w-full"
          type="number"
          min="1"
          max="365"
          [disabled]="scope().kind === 'plugin'"
          [required]="scope().kind === 'defaults'"
          [value]="preferences().retentionDays ?? ''"
          [placeholder]="'settings.voiceThreads.inherit' | transloco"
        />
      </label>
      <fieldset class="grid gap-2" [hidden]="scope().kind === 'defaults'">
        <div class="flex items-start gap-2">
          <span class="font-medium">{{ 'chat.voiceConversationView.profile.advanced' | transloco }}</span>
          <details class="text-sm">
            <summary class="cursor-pointer" [attr.aria-label]="'settings.voiceThreads.inactivityHelp' | transloco">
              ⓘ
            </summary>
            <p>{{ 'settings.voiceThreads.inactivityHelp' | transloco }}</p>
          </details>
        </div>
        <select
          #choice
          class="select select-sm w-full"
          [value]="mode()"
          [attr.aria-label]="'chat.voiceConversationView.profile.advanced' | transloco"
          (change)="setMode(choice.value)"
        >
          @if (scope().kind === 'chat') {
            <option value="inherit">{{ 'settings.voiceThreads.inherit' | transloco }}</option>
          }
          <option value="custom">{{ 'settings.voiceThreads.custom' | transloco }}</option>
          <option value="off">{{ 'settings.voiceThreads.off' | transloco }}</option>
        </select>
        <div class="grid gap-1" [hidden]="mode() !== 'custom'">
          <label class="grid gap-1">
            <span>{{ 'chat.voiceConversationView.profile.idle' | transloco }}</span>
            <input
              #wait
              type="number"
              class="input input-sm w-full"
              min="30"
              max="3600"
              [disabled]="scope().kind === 'defaults' || mode() !== 'custom'"
              [value]="customWait()"
            />
          </label>
          <details class="text-sm">
            <summary class="cursor-pointer" [attr.aria-label]="'settings.voiceThreads.waitHelp' | transloco">ⓘ</summary>
            <p>{{ 'settings.voiceThreads.waitHelp' | transloco }}</p>
          </details>
        </div>
        <div class="grid gap-1" [hidden]="mode() === 'off'">
          <label class="grid gap-1">
            <span>{{ 'chat.voiceConversationView.profile.countdown' | transloco }}</span>
            <input
              #response
              type="number"
              class="input input-sm w-full"
              min="5"
              max="120"
              [disabled]="scope().kind === 'defaults' || mode() === 'off'"
              [value]="preferences().countdownSeconds ?? ''"
              [placeholder]="'settings.voiceThreads.inherit' | transloco"
            />
          </label>
          <details class="text-sm">
            <summary class="cursor-pointer" [attr.aria-label]="'settings.voiceThreads.countdownHelp' | transloco">
              ⓘ
            </summary>
            <p>{{ 'settings.voiceThreads.countdownHelp' | transloco }}</p>
          </details>
        </div>
        @if (scope().kind === 'chat') {
          @if (mode() === 'inherit' && effectivePolicy(); as policy) {
            <p class="text-sm text-muted">
              @if (policy.inactivityDisabled) {
                {{ 'settings.voiceThreads.off' | transloco }}
              } @else {
                {{ 'chat.voiceConversationView.profile.idle' | transloco }} ·
                {{ 'chat.voiceConversationView.profile.seconds' | transloco: { seconds: policy.inactivitySeconds } }}
              }
            </p>
          }
          <p class="text-sm text-muted">{{ 'settings.voiceThreads.nextSession' | transloco }}</p>
        }
      </fieldset>
      <button class="btn btn-sm self-start" type="submit" [disabled]="saving()">
        {{ 'settings.voiceThreads.save' | transloco }}
      </button>
      @if (result(); as status) {
        <p role="status">{{ 'settings.voiceThreads.' + status | transloco }}</p>
      }
    </form>
  `,
  styles: `
    [hidden] {
      display: none;
    }
  `,
})
export class VoiceHostPreferencesEditor {
  readonly scope = input.required<Scope>();
  readonly preferences = input.required<VoiceHostPreferences>();
  readonly effectivePolicy = input<VoicePluginPolicy>();
  readonly saved = output<void>();
  private readonly api = inject(ApiClient);
  protected readonly saving = signal(false);
  protected readonly result = signal<'saved' | 'saveFailed' | undefined>(undefined);
  protected readonly mode = linkedSignal(() => {
    const inactivity = this.preferences().inactivity;
    return inactivity === 'off'
      ? 'off'
      : inactivity === undefined && this.scope().kind === 'chat'
        ? 'inherit'
        : 'custom';
  });

  protected customWait(): number {
    const value = this.preferences().inactivity;
    return typeof value === 'number' ? value : (this.effectivePolicy()?.inactivitySeconds ?? 120);
  }

  protected setMode(mode: string): void {
    if (mode === 'off' || mode === 'inherit' || mode === 'custom') this.mode.set(mode);
  }

  protected async save(days: string, wait: string, response: string): Promise<void> {
    if (this.saving()) return;
    const scope = this.scope();
    const mode = this.mode();
    const countdown = response ? Number(response) : undefined;
    const body = VoiceCatalogPreferencesSchema.safeParse(
      scope.kind === 'defaults'
        ? { scope: 'defaults', retentionDays: Number(days) }
        : scope.kind === 'plugin'
          ? {
              scope: 'plugin',
              pluginId: scope.pluginId,
              policy: {
                inactivitySeconds: Number(wait),
                countdownSeconds: countdown,
                ...(mode === 'off' ? { inactivityDisabled: true } : {}),
              },
            }
          : {
              scope: 'chat',
              voiceChatRef: scope.voiceChatRef,
              preferences: {
                retentionDays: days ? Number(days) : undefined,
                inactivity: mode === 'off' ? 'off' : mode === 'custom' ? Number(wait) : undefined,
                countdownSeconds: countdown,
              },
            },
    );
    if (!body.success) {
      this.result.set('saveFailed');
      return;
    }
    this.saving.set(true);
    this.result.set(undefined);
    try {
      await unwrap(voiceCatalogUpdatePreferences({ client: this.api.client, body: body.data }));
      this.result.set('saved');
      this.saved.emit();
    } catch {
      this.result.set('saveFailed');
    } finally {
      this.saving.set(false);
    }
  }
}
