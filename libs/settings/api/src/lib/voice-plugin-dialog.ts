import { CdkTrapFocus } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  afterNextRender,
  effect,
  inject,
  input,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { BackendService } from '@pi-kit/api';
import { Language, TranslocoPipe } from '@pi-kit/i18n';
import { VoiceSettingsDialogStore, connectVoiceSettingsChannel, type VoiceSettingsSource } from '@pi-kit/settings/data';

/** One host for creation, per-chat editing and plugin defaults; T10 supplies the authoritative callbacks. */
@Component({
  selector: 'pk-voice-plugin-dialog',
  imports: [TranslocoPipe, CdkTrapFocus],
  providers: [VoiceSettingsDialogStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="pk-wf">
      <div class="pk-backdrop"></div>
      <div
        #dialog
        class="win wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="voice-editor-title"
        tabindex="-1"
        cdkTrapFocus
        [cdkTrapFocusAutoCapture]="true"
        (keydown.escape)="$event.preventDefault(); $event.stopPropagation(); cancel()"
      >
        <div class="head">
          <h2 id="voice-editor-title">{{ 'settings.voiceEditor.title' | transloco }}</h2>
        </div>
        <div class="body">
          @if (state.phase() === 'loading') {
            <p role="status">{{ 'settings.voiceEditor.loading' | transloco }}</p>
          }
          <iframe
            #frame
            sandbox="allow-scripts"
            referrerpolicy="no-referrer"
            allow="microphone 'none'; camera 'none'; geolocation 'none'; display-capture 'none'; autoplay 'none'"
            [title]="'settings.voiceEditor.title' | transloco"
            [hidden]="state.phase() === 'loading' || state.phase() === 'failed'"
            [attr.aria-describedby]="state.error() ? 'voice-editor-error' : null"
            class="w-full min-h-80 border-0"
          ></iframe>
          @if (state.error()) {
            <p id="voice-editor-error" role="alert" class="text-error">{{ state.error() }}</p>
          }
          @if (state.phase() === 'saved') {
            <p role="status">{{ 'settings.voiceEditor.saved' | transloco }}</p>
          }
        </div>
        <div class="foot">
          <button type="button" class="btn btn-sm btn-ghost" (click)="cancel()">
            {{ 'settings.voiceEditor.cancel' | transloco }}
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            [disabled]="state.phase() !== 'ready'"
            (click)="state.collect()"
          >
            {{ (state.phase() === 'saving' ? 'settings.voiceEditor.saving' : 'settings.voiceEditor.save') | transloco }}
          </button>
        </div>
      </div>
    </div>
  `,
})
export class VoicePluginDialog implements OnDestroy {
  /** Bound once for this dialog. The owner recreates the component when the chat or plugin changes. */
  readonly source = input.required<VoiceSettingsSource>();
  readonly closed = output<void>();
  readonly saved = output<void>();
  protected readonly state = inject(VoiceSettingsDialogStore);
  private readonly backend = inject(BackendService);
  private readonly language = inject(Language);
  private readonly frame = viewChild.required<ElementRef<HTMLIFrameElement>>('frame');
  private readonly dialog = viewChild.required<ElementRef<HTMLElement>>('dialog');
  private cleanup: (() => void) | undefined;
  private disposed = false;

  constructor() {
    afterNextRender(() => {
      this.dialog().nativeElement.focus();
      void this.open();
    });
    effect(() => {
      if (this.state.phase() === 'saved') untracked(() => this.saved.emit());
    });
  }

  private async open(): Promise<void> {
    const source = this.source();
    const confirm = window.piKit?.confirmVoiceSettingsFrame;
    if (!confirm || !/^[A-Za-z][A-Za-z0-9._-]{0,255}$/.test(source.resourceId)) {
      void source.close?.().catch(() => undefined);
      this.state.fail();
      return;
    }
    try {
      const backend = await this.backend.url();
      if (this.disposed) return;
      const frame = this.frame().nativeElement;
      const receive = this.state.start(source, this.language.code(), (message) => channel.post(message));
      const dialogId = this.state.dialogId();
      frame.name = `voice-settings-${dialogId}`;
      const channel = connectVoiceSettingsChannel({
        frame,
        dialogId,
        confirm: () => confirm(dialogId, source.resourceId),
        receive,
        failed: () => this.state.fail(),
        dismiss: () => this.cancel(),
      });
      this.cleanup = () => {
        channel?.close();
        frame.remove();
        this.state.close();
      };
      frame.src = `${backend}/api/voice-settings/${source.resourceId}/frame.html`;
    } catch {
      void source.close?.().catch(() => undefined);
      if (!this.disposed) this.state.fail();
    }
  }

  protected cancel(): void {
    this.dispose();
    this.closed.emit();
  }

  private dispose(): void {
    this.disposed = true;
    this.cleanup?.();
    this.cleanup = undefined;
    this.state.close();
    void this.source()
      .close?.()
      .catch(() => undefined);
  }

  ngOnDestroy(): void {
    this.dispose();
  }
}
