import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { VoiceHostPreferencesEditor, VoicePluginDialog, type VoiceSettingsSource } from '@pi-kit/settings/api';
import { VoiceOutputBuffer } from './voice-output-buffer';
import type { VoiceConversationDetails, VoiceSettingsOpener } from './voice-view-ports';
import { VoiceConversationPresentation } from './voice-view-ports';

@Component({
  selector: 'pk-voice-profile',
  imports: [TranslocoPipe, VoiceHostPreferencesEditor, VoiceOutputBuffer, VoicePluginDialog],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section [attr.aria-label]="'chat.voiceConversationView.profile.heading' | transloco">
      <dl class="mt-2 grid gap-2">
        <div>
          <dt class="text-xs text-muted">{{ 'chat.voiceConversationView.profile.plugin' | transloco }}</dt>
          <dd class="font-semibold wrap-anywhere">{{ details().pluginName }}</dd>
        </div>
        <div>
          <dt class="text-xs text-muted">{{ 'chat.voiceConversationView.profile.module' | transloco }}</dt>
          <dd class="font-semibold wrap-anywhere">{{ details().moduleName }}</dd>
        </div>
      </dl>
      @if (details().fixedFields.length) {
        <dl class="mt-2 space-y-2 text-sm">
          @for (field of details().fixedFields; track $index) {
            <div class="wrap-anywhere">
              <dt class="opacity-75">{{ field.label }}</dt>
              <dd>{{ field.value }}</dd>
            </div>
          }
        </dl>
      }
      <h3 class="mt-4 font-semibold">{{ 'chat.voiceConversationView.profile.settings' | transloco }}</h3>
      @if (details().hostPreferences; as preferences) {
        <pk-voice-host-preferences
          class="mt-2 block"
          [scope]="{ kind: 'chat', voiceChatRef: ref() }"
          [preferences]="preferences"
          [effectivePolicy]="details().nextSessionPolicy"
          (saved)="presentation?.refresh?.()"
        />
      } @else if (details().nextSessionPolicy; as policy) {
        <details class="mt-4 text-sm">
          <summary class="cursor-pointer font-medium">
            {{ 'chat.voiceConversationView.profile.advanced' | transloco }}
          </summary>
          <dl class="mt-2 space-y-2">
            <div>
              <dt class="opacity-75">{{ 'chat.voiceConversationView.profile.idle' | transloco }}</dt>
              <dd>
                {{ 'chat.voiceConversationView.profile.seconds' | transloco: { seconds: policy.inactivitySeconds } }}
              </dd>
            </div>
            <div>
              <dt class="opacity-75">{{ 'chat.voiceConversationView.profile.countdown' | transloco }}</dt>
              <dd>
                {{ 'chat.voiceConversationView.profile.seconds' | transloco: { seconds: policy.countdownSeconds } }}
              </dd>
            </div>
          </dl>
        </details>
      }
      @if (details().durationBilling) {
        <p class="mt-3 text-sm opacity-80">{{ 'chat.voiceConversationView.profile.cost' | transloco }}</p>
      }
      @if (opener()) {
        <button
          #edit
          type="button"
          class="btn btn-sm mt-3"
          data-testid="voice-edit-settings"
          [disabled]="opening() || !!source()"
          (click)="open()"
        >
          {{ 'chat.voiceConversationView.profile.edit' | transloco }}
        </button>
        <div role="status" aria-atomic="true" class="text-sm">
          @if (opening()) {
            {{ 'chat.voiceConversationView.profile.loading' | transloco }}
          } @else if (failed()) {
            {{ 'chat.voiceConversationView.profile.unavailable' | transloco }}
          }
        </div>
      }
    </section>

    <pk-voice-output-buffer />

    @if (source(); as settings) {
      <pk-voice-plugin-dialog [source]="settings" (closed)="close()" (saved)="settingsSaved.emit(ref())" />
    }
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
  `,
})
export class VoiceProfile {
  protected readonly presentation = inject(VoiceConversationPresentation, { optional: true });
  readonly ref = input.required<VoiceChatRef>();
  readonly details = input.required<VoiceConversationDetails>();
  readonly opener = input<VoiceSettingsOpener>();
  readonly settingsSaved = output<VoiceChatRef>();
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly editButton = viewChild<ElementRef<HTMLButtonElement>>('edit');
  protected readonly source = signal<VoiceSettingsSource | undefined>(undefined);
  protected readonly opening = signal(false);
  protected readonly failed = signal(false);

  protected async open(): Promise<void> {
    const opener = this.opener();
    if (!opener || this.opening() || this.source()) return;
    this.opening.set(true);
    this.failed.set(false);
    const source = await opener(this.ref()).catch(() => undefined);
    const editSource = source?.init.scope === 'voiceChat' && source.init.mode === 'edit' ? source : undefined;
    if (this.destroyRef.destroyed || !editSource) void source?.close?.().catch(() => undefined);
    if (this.destroyRef.destroyed) return;
    this.opening.set(false);
    this.source.set(editSource);
    this.failed.set(!editSource);
    if (!editSource) this.focusEdit();
  }

  protected close(): void {
    this.source.set(undefined);
    this.focusEdit();
  }

  private focusEdit(): void {
    afterNextRender(
      () => {
        const button = this.editButton()?.nativeElement;
        if (button && button.ownerDocument.activeElement === button.ownerDocument.body) button.focus();
      },
      { injector: this.injector },
    );
  }
}
