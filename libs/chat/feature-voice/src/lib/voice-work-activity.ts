import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { TranslocoPipe } from '@pi-kit/i18n';
import { PkIcon, PkTip } from '@pi-kit/design-system';
import { compareVoiceDateTimes, VOICE_ROUTING_LIMITS, type VoiceChatRef } from '@pi-kit/protocol';
import {
  VoiceConversationPresentation,
  VoiceWorkRouting,
  type VoiceWorkCandidate,
  type VoiceWorkRef,
} from './voice-view-ports';
import { VoiceWorkPanelState } from './voice-work-panel-state';
import { workKey } from './voice-work-presentation';

const routingStatus = {
  unavailable: 'chat.voiceConversationView.routing.unavailable',
  revoked: 'chat.voiceConversationView.routing.revoked',
  unknown: 'chat.voiceConversationView.routing.unknown',
  confirmed: 'chat.voiceConversationView.routing.confirmed',
  saving: 'chat.voiceConversationView.routing.saving',
} as const;

const proposalLabels = {
  pending: 'chat.voiceConversationView.routing.proposalPending',
  declined: 'chat.voiceConversationView.routing.proposalDeclined',
  recorded: 'chat.voiceConversationView.routing.proposalRecorded',
  unknown: 'chat.voiceConversationView.routing.proposalUnknown',
} as const;

const dayMs = 24 * 60 * 60 * 1000;

@Component({
  selector: 'pk-voice-work-activity',
  imports: [DatePipe, PkIcon, PkTip, TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="voice-work">
      @if (activity(); as work) {
        @if (work.access === 'loading') {
          <p class="text-sm" role="status">{{ 'chat.voiceConversationView.routing.loading' | transloco }}</p>
        } @else if (work.access !== 'ready') {
          <p class="text-sm" role="status">{{ statusLabels[work.access] | transloco }}</p>
          <button type="button" class="btn btn-sm btn-ghost" (click)="refresh()">
            {{ 'chat.voiceConversationView.routing.refresh' | transloco }}
          </button>
        } @else {
          @if (work.proposal || work.proposalDecision) {
            <div class="space-y-2" aria-labelledby="voice-work-proposal-heading">
              <h3 class="text-sm font-semibold" id="voice-work-proposal-heading">
                {{ 'chat.voiceConversationView.routing.proposal' | transloco }}
              </h3>
              @if (work.proposal; as proposal) {
                <p class="text-sm wrap-anywhere">
                  {{ 'chat.voiceConversationView.routing.sendTo' | transloco }} {{ proposal.target.title }}
                </p>
                @if (work.canApproveProposal && work.target.status === 'ready') {
                  <p class="text-xs opacity-75 wrap-anywhere">
                    {{ work.target.chat.instanceName }} Â· {{ work.target.chat.projectName }}
                  </p>
                }
                <p class="text-sm wrap-anywhere whitespace-pre-wrap" [textContent]="proposal.text"></p>
                @if (!work.canApproveProposal) {
                  <p class="text-sm opacity-80">
                    {{ 'chat.voiceConversationView.routing.proposalTargetChanged' | transloco }}
                  </p>
                }
                <div class="flex flex-wrap gap-2">
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    [disabled]="!work.canApproveProposal || work.proposalDecision === 'pending'"
                    (click)="decideProposal(proposal.requestId, 'approve')"
                  >
                    {{ 'chat.voiceConversationView.routing.approveProposal' | transloco }}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm btn-ghost"
                    [disabled]="work.proposalDecision === 'pending'"
                    (click)="decideProposal(proposal.requestId, 'decline')"
                  >
                    {{ 'chat.voiceConversationView.routing.declineProposal' | transloco }}
                  </button>
                </div>
              }
              @if (work.proposalDecision; as decision) {
                <p class="text-sm" role="status">{{ proposalStatus[decision] | transloco }}</p>
              }
            </div>
          }
          <div class="space-y-2">
            @if (work.canSetTarget === false) {
              <p class="text-sm opacity-80">{{ 'chat.voiceConversationView.routing.startToSetTarget' | transloco }}</p>
            }
            @for (section of sections(); track section.label) {
              @if (!section.other || section.rows.length) {
                <h3 class="pt-2 text-xs font-semibold text-muted">
                  {{ section.label | transloco }}
                </h3>
              }
              <ul class="space-y-1">
                @for (item of section.rows; track key(item.chat.chatRef)) {
                  @let current = currentKey() === key(item.chat.chatRef);
                  @let name = preview(item.chat)?.title ?? item.chat.title;
                  @let description =
                    preview(item.chat)?.text || item.chat.instanceName + ' Â· ' + item.chat.projectName;
                  @let targetLabel =
                    (current
                      ? 'chat.voiceConversationView.controls.currentTarget'
                      : 'chat.voiceConversationView.controls.setTarget'
                    ) | transloco: { title: name };
                  <li class="flex min-w-0 items-center gap-1">
                    <button
                      type="button"
                      class="pk-thread min-w-0 flex-1 text-left"
                      data-testid="voice-work-row"
                      [attr.aria-current]="current ? 'true' : null"
                      (click)="openWork(item.chat.chatRef)"
                    >
                      <span class="title" [style.opacity]="item.opacity" [title]="name">{{ name }}</span>
                      <span class="sum"
                        ><span class="txt">{{ description }}</span></span
                      >
                      @if (item.at; as at) {
                        <span class="f text-muted">
                          {{
                            (item.selected
                              ? 'chat.voiceConversationView.routing.lastSelected'
                              : 'chat.voiceConversationView.routing.lastUsed'
                            ) | transloco
                          }}
                          <time [attr.datetime]="at">{{ at | date: 'medium' }}</time>
                        </span>
                      }
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost btn-xs btn-square shrink-0"
                      data-testid="voice-set-target"
                      [class.text-primary]="current"
                      [attr.aria-pressed]="current"
                      [attr.aria-label]="targetLabel"
                      [pkTip]="targetLabel"
                      [attr.aria-disabled]="targetLocked() || current"
                      [class.opacity-50]="targetLocked() && !current"
                      (click)="saveTarget(item.chat.chatRef)"
                    >
                      <pk-icon name="target" size="16" />
                    </button>
                  </li>
                } @empty {
                  @if (section.recent) {
                    <li class="text-sm opacity-80">
                      {{ 'chat.voiceConversationView.routing.noAssignments' | transloco }}
                    </li>
                  }
                }
              </ul>
            }
            <p class="text-sm" role="status" aria-atomic="true">
              @if (targetResult(); as result) {
                {{ statusLabels[result] | transloco }}
              }
            </p>
          </div>

          <button
            type="button"
            class="btn btn-sm btn-ghost justify-self-start"
            data-testid="voice-refresh-work"
            (click)="refresh()"
          >
            {{ 'chat.voiceConversationView.routing.refresh' | transloco }}
          </button>
        }
      } @else {
        <p class="text-sm opacity-80">{{ 'chat.voiceConversationView.routing.unavailable' | transloco }}</p>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
    .voice-work {
      display: grid;
      gap: 1rem;
    }
  `,
})
export class VoiceWorkActivityPanel {
  readonly ref = input.required<VoiceChatRef>();
  private readonly routing = inject(VoiceWorkRouting, { optional: true });
  private readonly presentation = inject(VoiceConversationPresentation, { optional: true });
  private readonly panels = inject(VoiceWorkPanelState);
  private readonly panel = computed(() => this.panels.for(this.ref()));
  protected readonly activity = computed(() => this.routing?.activity(this.ref()));
  protected readonly targetResult = computed(() => this.panel().targetResult());
  protected readonly targetLocked = computed(() => {
    const activity = this.activity();
    const result = this.targetResult();
    return (
      activity?.access !== 'ready' ||
      activity.canSetTarget === false ||
      activity.target.status === 'unknown' ||
      result === 'saving' ||
      result === 'unknown'
    );
  });
  protected readonly currentKey = computed(() => {
    const target = this.activity()?.target;
    return target?.status === 'ready' ? workKey(target.chat.chatRef) : undefined;
  });
  protected readonly proposalStatus = proposalLabels;
  private readonly now = signal(Date.now());

  constructor() {
    const timer = setInterval(() => this.now.set(Date.now()), 30_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  protected readonly sections = computed(() => {
    const work = this.activity();
    const active = this.currentKey();
    const used = [...(work?.assignments ?? []), ...(work?.inactiveAssignments ?? [])].sort((left, right) =>
      compareVoiceDateTimes(right.lastSuccessfulAction.at, left.lastSuccessfulAction.at),
    );
    const keys = new Set(used.map(({ chat }) => workKey(chat.chatRef)));
    if (active) keys.add(active);
    const current =
      work?.target.status === 'ready'
        ? [{ chat: work.target.chat, at: undefined, selected: false, opacity: undefined }]
        : [];
    const now = this.now();
    const inactiveMs =
      (this.presentation?.details(this.ref())?.retentionDays ?? VOICE_ROUTING_LIMITS.inactiveAfterDays) * dayMs;
    const recent = used.flatMap(({ chat, lastSuccessfulAction }) => {
      const at = lastSuccessfulAction.at;
      const age = Math.max(0, now - Date.parse(at));
      if (workKey(chat.chatRef) === active || age >= inactiveMs) return [];
      return [{ chat, at, selected: lastSuccessfulAction.kind === 'select', opacity: 1 - (0.25 * age) / inactiveMs }];
    });
    const available = (work?.candidates ?? [])
      .filter((chat) => !keys.has(workKey(chat.chatRef)))
      .map((chat) => ({ chat, at: undefined, selected: false, opacity: undefined }));
    return [
      { other: false, recent: false, label: 'chat.voiceConversationView.routing.current', rows: current },
      { other: false, recent: true, label: 'chat.voiceConversationView.routing.recent', rows: recent },
      { other: true, recent: false, label: 'chat.voiceConversationView.controls.otherWork', rows: available },
    ];
  });
  protected readonly key = workKey;
  protected readonly statusLabels = routingStatus;

  protected preview(chat: VoiceWorkCandidate): { title: string; text: string } | undefined {
    return this.routing?.preview?.(chat);
  }
  protected decideProposal(requestId: string, decision: 'approve' | 'decline'): void {
    void this.routing?.decideProposal?.(this.ref(), requestId, decision);
  }

  protected saveTarget(selected: VoiceWorkRef): void {
    if (this.targetLocked() || this.currentKey() === workKey(selected)) return;
    void this.panels.setTarget(this.ref(), selected);
  }

  protected refresh(): void {
    void this.panels.refresh(this.ref());
  }

  protected openWork(ref: VoiceWorkRef): void {
    this.routing?.openWork(ref);
  }
}
