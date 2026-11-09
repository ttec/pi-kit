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
import { VoicePluginDialog, type VoiceSettingsSource } from '@pi-kit/settings/api';
import type { VoiceConversationDetails, VoiceSettingsOpener } from './voice-view-ports';

@Component({
  selector: 'pk-voice-profile',
  imports: [TranslocoPipe, VoicePluginDialog],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section aria-labelledby="voice-profile-heading">
      <h2 id="voice-profile-heading" class="text-base font-semibold">
        {{ 'chat.voiceConversationView.profile.heading' | transloco }}
      </h2>
      <p class="mt-2 text-sm font-medium wrap-anywhere">{{ details().profile }}</p>
      <p class="mt-1 text-sm opacity-80">{{ 'chat.voiceConversationView.profile.fixed' | transloco }}</p>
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
      @if (details().nextSessionPolicy; as policy) {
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
