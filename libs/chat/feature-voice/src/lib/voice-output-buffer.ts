import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { playbackBufferCeilingMs, playbackBufferMonitor, playbackPreferenceLimit } from '@pi-kit/chat/data';
import { Language, TranslocoPipe } from '@pi-kit/i18n';

const messages = 'chat.voiceConversationView.profile.outputBuffer.';
const preferenceLabels = ['lowLatency', 'towardLowLatency', 'balanced', 'towardStableAudio', 'stableAudio'];

@Component({
  selector: 'pk-voice-output-buffer',
  imports: [TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="mt-4 border-t border-base-content/15 pt-3 text-sm"
      [attr.aria-label]="messages + 'heading' | transloco"
    >
      <h3 class="font-semibold">{{ messages + 'heading' | transloco }}</h3>
      <p class="mt-1">{{ messages + snapshot().phase | transloco }}</p>

      <div class="mt-1" aria-hidden="true">
        <div class="buffer-chart" [style.--target]="chart().target + '%'" [style.--mean]="chart().mean + '%'">
          <div class="buffer-track">
            @if (snapshot().range) {
              <div class="buffer-band" [style.left.%]="chart().minimum" [style.width.%]="chart().width"></div>
            }
          </div>
          <span class="buffer-marker target-marker"></span>
          <span class="buffer-label target-label">{{ messages + 'target' | transloco }}</span>
          @if (snapshot().range) {
            <span class="buffer-marker mean-marker"></span>
            <span class="buffer-label mean-label">{{ messages + 'mean' | transloco }}</span>
          }
        </div>
        <div class="flex justify-between text-xs tabular-nums opacity-80">
          <span>{{ messages + 'milliseconds' | transloco: { value: 0 } }}</span>
          <span>{{ messages + 'milliseconds' | transloco: { value: number().format(chart().scale) } }}</span>
        </div>
      </div>

      <dl class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 tabular-nums">
        <div>
          <dt class="text-xs opacity-80">{{ messages + 'target' | transloco }}</dt>
          <dd>{{ messages + 'milliseconds' | transloco: { value: number().format(snapshot().targetMs) } }}</dd>
        </div>
        @if (snapshot().range; as range) {
          <div>
            <dt class="text-xs opacity-80">{{ messages + 'mean' | transloco }}</dt>
            <dd>{{ messages + 'milliseconds' | transloco: { value: number().format(range.meanMs) } }}</dd>
          </div>
          <div>
            <dt class="text-xs opacity-80">{{ messages + 'minimum' | transloco }}</dt>
            <dd>{{ messages + 'milliseconds' | transloco: { value: number().format(range.minMs) } }}</dd>
          </div>
          <div>
            <dt class="text-xs opacity-80">{{ messages + 'maximum' | transloco }}</dt>
            <dd>{{ messages + 'milliseconds' | transloco: { value: number().format(range.maxMs) } }}</dd>
          </div>
        }
      </dl>
      <p class="mt-2 tabular-nums">{{ messages + 'underruns' | transloco: { count: snapshot().underruns } }}</p>

      <label class="mt-3 block font-medium">
        {{ messages + 'preference' | transloco }}
        <input
          #preference
          type="range"
          class="mt-2 block w-full accent-current"
          [min]="-preferenceLimit"
          [max]="preferenceLimit"
          step="1"
          [value]="snapshot().preference"
          [attr.aria-valuetext]="messages + preferenceLabel() | transloco"
          (input)="updatePreference(preference.valueAsNumber)"
        />
      </label>
      <div class="mt-1 flex justify-between gap-2 text-xs" aria-hidden="true">
        <span>{{ messages + 'lowLatency' | transloco }}</span>
        <span>{{ messages + 'stableAudio' | transloco }}</span>
      </div>
    </section>
  `,
  styles: `
    .buffer-chart {
      position: relative;
      height: 3.75rem;
    }
    .buffer-track {
      position: absolute;
      inset: 1.4rem 0;
      border-block: 1px solid currentColor;
    }
    .buffer-band {
      position: absolute;
      inset-block: 0;
      background: currentColor;
      opacity: 0.25;
    }
    .buffer-marker {
      position: absolute;
      inset-block: 1.1rem;
      border-left: 2px solid currentColor;
    }
    .target-marker {
      left: var(--target);
    }
    .mean-marker {
      left: var(--mean);
      border-left-style: dashed;
    }
    .buffer-label {
      position: absolute;
      transform: translateX(-50%);
      font-size: 0.75rem;
    }
    .target-label {
      top: 0;
      left: clamp(3ch, var(--target), 100% - 3ch);
    }
    .mean-label {
      bottom: 0;
      left: clamp(5ch, var(--mean), 100% - 5ch);
    }
  `,
})
export class VoiceOutputBuffer {
  private readonly language = inject(Language);
  protected readonly number = computed(
    () => new Intl.NumberFormat(this.language.locale(), { maximumFractionDigits: 2 }),
  );
  protected readonly messages = messages;
  protected readonly preferenceLimit = playbackPreferenceLimit;
  protected readonly snapshot = signal(playbackBufferMonitor.snapshot());
  protected readonly preferenceLabel = computed(
    () => preferenceLabels[this.snapshot().preference + this.preferenceLimit],
  );
  protected readonly chart = computed(() => {
    const { targetMs, range } = this.snapshot();
    const maximum = Math.max(targetMs, range?.maxMs ?? 0);
    const scale = Math.min(playbackBufferCeilingMs, Math.max(300, Math.ceil(maximum / 100) * 100));
    const percent = (value: number) => (value / scale) * 100;
    return {
      scale,
      target: percent(targetMs),
      mean: percent(range?.meanMs ?? 0),
      minimum: percent(range?.minMs ?? 0),
      width: range ? percent(range.maxMs - range.minMs) : 0,
    };
  });

  constructor() {
    const document = inject(DOCUMENT);
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = () => this.snapshot.set(playbackBufferMonitor.snapshot());
    const watchVisibility = () => {
      clearInterval(timer);
      if (document.visibilityState === 'hidden') return;
      update();
      timer = setInterval(update, 250);
    };
    watchVisibility();
    document.addEventListener('visibilitychange', watchVisibility);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', watchVisibility);
    });
  }

  protected updatePreference(value: number): void {
    playbackBufferMonitor.setPreference(value);
    this.snapshot.set(playbackBufferMonitor.snapshot());
  }
}
