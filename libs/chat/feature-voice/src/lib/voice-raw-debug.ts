import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { TranslocoPipe } from '@pi-kit/i18n';
import type { VoiceDebugEntry, VoiceDebugStep } from '@pi-kit/protocol';

@Component({
  selector: 'pk-voice-raw-debug',
  imports: [TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <details class="my-2 rounded-field border border-base-300 px-3 py-2 text-sm" data-testid="voice-raw-debug">
      <summary class="cursor-pointer font-medium">
        {{ 'chat.voiceConversationView.debug.label' | transloco }}
      </summary>
      <p class="my-2 text-muted">{{ 'chat.voiceConversationView.debug.description' | transloco }}</p>
      <ol class="space-y-2 list-none p-0">
        @for (row of rows(); track $index) {
          @let step = row.step;
          <li class="wrap-anywhere" [attr.data-stage]="step.stage">
            @switch (step.stage) {
              @case ('modelCall') {
                <strong>{{ 'chat.voiceConversationView.debug.modelCall' | transloco }}</strong>
                <code class="ms-2">#{{ step.call }} {{ step.tool }}</code>
              }
              @case ('functionResult') {
                <strong>{{ 'chat.voiceConversationView.debug.functionResult' | transloco }}</strong>
                <code class="ms-2">#{{ step.call }} {{ step.tool }}</code>
              }
              @case ('selection') {
                <strong>{{
                  (step.decision === 'emitted'
                    ? 'chat.voiceConversationView.debug.emitted'
                    : 'chat.voiceConversationView.debug.declined'
                  ) | transloco
                }}</strong>
                @if (step.tool) {
                  <code class="ms-2">{{ step.tool }}</code>
                }
                @if (step.modelStage) {
                  <code class="ms-2">{{ step.modelStage }}</code>
                }
              }
              @case ('target') {
                <strong>{{ 'chat.voiceConversationView.debug.target' | transloco }}</strong>
                <code class="ms-2">{{ step.status }}</code>
                @if (step.targetName) {
                  <span class="ms-2" [textContent]="step.targetName"></span>
                }
                @if (step.targetRef) {
                  <code class="block">{{ step.targetRef.instanceId }}/{{ step.targetRef.threadId }}</code>
                }
              }
              @case ('dispatch') {
                <strong>{{ 'chat.voiceConversationView.debug.dispatch' | transloco }}</strong>
                <code class="ms-2">{{ step.action }}</code>
                @if (step.targetName) {
                  <span class="ms-2" [textContent]="step.targetName"></span>
                }
                <pre
                  class="mt-1 max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere"
                  [textContent]="row.args"
                ></pre>
              }
              @case ('reply') {
                <strong>{{ 'chat.voiceConversationView.debug.reply' | transloco }}</strong>
                <code class="ms-2">{{ step.status }}</code>
                @if (step.reason) {
                  <code class="ms-2">{{ step.reason }}</code>
                }
                @if (step.result) {
                  <p class="whitespace-pre-wrap" [textContent]="step.result"></p>
                }
                @if (row.args && !step.json) {
                  <pre class="whitespace-pre-wrap" [textContent]="row.args"></pre>
                }
                @if (step.targetName) {
                  <p [textContent]="step.targetName"></p>
                }
                @if (step.targetRef) {
                  <code class="block">{{ step.targetRef.instanceId }}/{{ step.targetRef.threadId }}</code>
                }
              }
              @case ('noDispatch') {
                <strong>{{ 'chat.voiceConversationView.debug.noDispatch' | transloco }}</strong>
                <code class="ms-2">{{ step.reason }}</code>
              }
            }
            @if (row.json) {
              <pre class="mt-1 max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere" [textContent]="row.json"></pre>
            }
            @if (row.omitted) {
              <span class="ms-2 text-muted">{{ 'chat.voiceConversationView.debug.' + row.omitted | transloco }}</span>
            }
          </li>
        }
      </ol>
      @if (!hasDispatchEvidence()) {
        <p class="mt-2">{{ 'chat.voiceConversationView.debug.noDispatch' | transloco }}</p>
      }
    </details>
  `,
})
export class VoiceRawDebug {
  readonly entry = input.required<VoiceDebugEntry>();
  protected readonly rows = computed(() =>
    this.entry().steps.map((step: VoiceDebugStep) => ({
      step,
      json: 'json' in step && step.json ? JSON.stringify(JSON.parse(step.json), null, 2) : undefined,
      omitted: 'omitted' in step ? step.omitted : undefined,
      args:
        step.stage === 'dispatch'
          ? JSON.stringify(step.args, null, 2)
          : step.stage === 'reply' && step.stages
            ? JSON.stringify(step.stages, null, 2)
            : undefined,
    })),
  );
  protected readonly hasDispatchEvidence = computed(() =>
    this.entry().steps.some(({ stage }) => stage === 'dispatch' || stage === 'noDispatch'),
  );
}
