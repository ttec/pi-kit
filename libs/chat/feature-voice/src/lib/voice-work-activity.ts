import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { TranslocoPipe } from '@pi-kit/i18n';
import { PkIcon, PkTip } from '@pi-kit/design-system';
import { compareVoiceDateTimes, WORK_DELIVERY_LIMITS, type DeliveryResult, type VoiceChatRef } from '@pi-kit/protocol';
import {
  VoiceWorkRouting,
  type VoiceOneOffSelection,
  type VoiceWorkCandidate,
  type VoiceWorkRef,
} from './voice-view-ports';
import { VoiceWorkPanelState } from './voice-work-panel-state';
import { deliveryLabels, workChat, workKey } from './voice-work-presentation';

const routingStatus = {
  unavailable: 'chat.voiceConversationView.routing.unavailable',
  revoked: 'chat.voiceConversationView.routing.revoked',
  unknown: 'chat.voiceConversationView.routing.unknown',
  confirmed: 'chat.voiceConversationView.routing.confirmed',
  saving: 'chat.voiceConversationView.routing.saving',
} as const;

const workOutcomeLabels = {
  finished: 'chat.voiceConversationView.routing.finished',
  error: 'chat.voiceConversationView.routing.workError',
  aborted: 'chat.voiceConversationView.routing.aborted',
} as const;

const proposalLabels = {
  pending: 'chat.voiceConversationView.routing.proposalPending',
  declined: 'chat.voiceConversationView.routing.proposalDeclined',
  recorded: 'chat.voiceConversationView.routing.proposalRecorded',
  unknown: 'chat.voiceConversationView.routing.proposalUnknown',
} as const;

@Component({
  selector: 'pk-voice-work-activity',
  imports: [PkIcon, PkTip, TranslocoPipe],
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
            @for (section of sections(); track section.other) {
              @if (section.other && section.rows.length) {
                <h3 class="pt-2 text-xs font-semibold text-muted">
                  {{ 'chat.voiceConversationView.controls.otherWork' | transloco }}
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
                      <span class="title" [class.text-muted]="item.older" [title]="name">{{ name }}</span>
                      <span class="sum"
                        ><span class="txt">{{ description }}</span></span
                      >
                      @if (item.older) {
                        <span class="f text-muted">{{ 'chat.voiceConversationView.controls.older' | transloco }}</span>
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
                  @if (!section.other) {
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

          <div class="space-y-2">
            <label class="block text-sm font-semibold" for="voice-one-off-select">
              {{ 'chat.voiceConversationView.routing.oneOff' | transloco }}
            </label>
            <p id="voice-one-off-help" class="text-sm opacity-80">
              {{
                (work.canDelegate === false
                  ? 'chat.voiceConversationView.routing.deliveryUnavailable'
                  : 'chat.voiceConversationView.routing.oneOffHelp'
                ) | transloco
              }}
            </p>
            <select
              id="voice-one-off-select"
              class="select select-sm w-full min-w-0"
              data-testid="voice-one-off-select"
              aria-describedby="voice-one-off-help"
              [value]="oneOffChoice()"
              [disabled]="work.canDelegate === false"
              (change)="chooseOneOff($event)"
            >
              <option value="">{{ 'chat.voiceConversationView.routing.clear' | transloco }}</option>
              @if (staleOneOff()) {
                <option [value]="oneOffChoice()" disabled>
                  {{ 'chat.voiceConversationView.routing.staleChoice' | transloco }}
                </option>
              }
              @for (chat of work.candidates; track key(chat.chatRef)) {
                <option [value]="key(chat.chatRef)">
                  {{ chat.title }} Â· {{ chat.instanceName }} Â· {{ chat.projectName }}
                </option>
              }
            </select>
            @if (staleOneOff()) {
              <p class="text-sm" role="status">{{ 'chat.voiceConversationView.routing.staleChoice' | transloco }}</p>
            }
            @if (work.canDelegate === true) {
              @if (dispatchTarget(); as target) {
                <p class="text-sm wrap-anywhere">
                  {{ 'chat.voiceConversationView.routing.sendTo' | transloco }} {{ target.title }} Â·
                  {{ target.instanceName }} Â· {{ target.projectName }}
                </p>
              }
              <label class="block text-sm" for="voice-work-draft">
                {{ 'chat.voiceConversationView.routing.workDraft' | transloco }}
              </label>
              <textarea
                id="voice-work-draft"
                class="textarea w-full"
                [value]="workDraft()"
                (input)="editWorkDraft($event)"
              ></textarea>
              <button type="button" class="btn btn-sm" [disabled]="!canSendWork()" (click)="sendWork()">
                {{ 'chat.voiceConversationView.routing.sendWork' | transloco }}
              </button>
            }
            <p class="text-sm" role="status" aria-atomic="true">
              @if (workSendStatus(); as status) {
                {{ status | transloco }}
              }
            </p>
          </div>

          <div>
            <h3 class="text-sm font-semibold">{{ 'chat.voiceConversationView.routing.deliveries' | transloco }}</h3>
            @if (work.receipts.length) {
              <ul class="voice-rows">
                @for (item of work.receipts; track item.delivery.requestId + '/' + key(item.delivery.threadRef)) {
                  <li class="wrap-anywhere" data-testid="voice-work-receipt">
                    @if (receiptTarget(item.delivery); as chat) {
                      <p class="text-sm font-medium">{{ chat.title }}</p>
                      <p class="text-xs opacity-75">{{ chat.instanceName }} Â· {{ chat.projectName }}</p>
                    }
                    <p class="text-sm">{{ deliveryKey(item.delivery) | transloco }}</p>
                    @if (item.sdkEvidence === 'accepted') {
                      <p class="text-sm">{{ 'chat.voiceConversationView.routing.accepted' | transloco }}</p>
                    } @else if (item.sdkEvidence === 'handled') {
                      <p class="text-sm">{{ 'chat.voiceConversationView.routing.handled' | transloco }}</p>
                    }
                    @if (item.workOutcome; as outcome) {
                      <p class="text-sm">{{ outcomes[outcome] | transloco }}</p>
                    }
                    @if (item.delivery.status === 'unknown' && item.delivery.retry === 'blockedUnknown') {
                      <p class="mt-1 text-sm opacity-80">
                        {{ 'chat.voiceConversationView.routing.unknownHelp' | transloco }}
                      </p>
                    }
                  </li>
                }
              </ul>
            } @else {
              <p class="mt-1 text-sm opacity-80">{{ 'chat.voiceConversationView.routing.noReceipts' | transloco }}</p>
            }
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
    .voice-rows {
      margin-top: 0.4rem;
      list-style: none;
      padding: 0;
    }
    .voice-rows li {
      border-top: 1px solid var(--color-base-300);
      padding-block: 0.55rem;
    }
  `,
})
export class VoiceWorkActivityPanel {
  readonly ref = input.required<VoiceChatRef>();
  readonly oneOffChanged = output<VoiceOneOffSelection>();
  private readonly routing = inject(VoiceWorkRouting, { optional: true });
  private readonly panels = inject(VoiceWorkPanelState);
  private readonly panel = computed(() => this.panels.for(this.ref()));
  protected readonly activity = computed(() => this.routing?.activity(this.ref()));
  protected readonly oneOffChoice = computed(() => this.panel().oneOffChoice());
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
  protected readonly staleOneOff = computed(() => !!this.oneOffChoice() && !this.candidate(this.oneOffChoice()));
  protected readonly proposalStatus = proposalLabels;
  protected readonly workDraft = computed(() => this.panel().draft());
  protected readonly workSendStatus = computed(() => {
    const status = this.panel().sendResult();
    return status ? 'chat.voiceConversationView.routing.' + status : undefined;
  });
  protected readonly dispatchTarget = computed(() => {
    const choice = this.oneOffChoice();
    if (choice) return this.candidate(choice);
    const target = this.activity()?.target;
    return target?.status === 'ready' ? target.chat : undefined;
  });
  protected readonly canSendWork = computed(
    () =>
      this.activity()?.canDelegate === true &&
      !!this.routing?.sendWork &&
      !!this.dispatchTarget() &&
      !this.panel().sendingWork() &&
      (!!this.oneOffChoice() || !['saving', 'unknown'].includes(this.targetResult() ?? '')) &&
      !!this.workDraft().trim() &&
      new TextEncoder().encode(this.workDraft()).length <= WORK_DELIVERY_LIMITS.textBytes,
  );
  protected readonly associatedRows = computed(() => {
    const work = this.activity();
    if (!work) return [];
    const inactive = work.inactiveAssignments ?? [];
    const older = new Set(inactive.map((item) => workKey(item.chat.chatRef)));
    const used = [...work.assignments, ...inactive].sort((left, right) =>
      compareVoiceDateTimes(right.lastSuccessfulAction.at, left.lastSuccessfulAction.at),
    );
    const rows = new Map(
      used.map((item) => [
        workKey(item.chat.chatRef),
        { chat: item.chat, older: older.has(workKey(item.chat.chatRef)) },
      ]),
    );
    if (work.target.status === 'ready' && !rows.has(workKey(work.target.chat.chatRef))) {
      rows.set(workKey(work.target.chat.chatRef), { chat: work.target.chat, older: false });
    }
    return [...rows.values()];
  });
  protected readonly sections = computed(() => {
    const associated = this.associatedRows();
    const keys = new Set(associated.map(({ chat }) => workKey(chat.chatRef)));
    const available = (this.activity()?.candidates ?? [])
      .filter((chat) => !keys.has(workKey(chat.chatRef)))
      .map((chat) => ({ chat, older: false }));
    return [
      { other: false, rows: associated },
      { other: true, rows: available },
    ];
  });
  protected readonly key = workKey;
  protected readonly statusLabels = routingStatus;

  protected preview(chat: VoiceWorkCandidate): { title: string; text: string } | undefined {
    return this.routing?.preview?.(chat);
  }
  protected readonly outcomes = workOutcomeLabels;

  protected candidate(key: string): VoiceWorkCandidate | undefined {
    return this.activity()?.candidates.find((chat) => workKey(chat.chatRef) === key);
  }

  protected chooseOneOff(event: Event): void {
    const activity = this.activity();
    if (activity?.access !== 'ready' || activity.canDelegate === false) return;
    const choice = (event.target as HTMLSelectElement).value;
    const destination = this.candidate(choice)?.chatRef;
    if (choice && !destination) return;
    this.panel().oneOffChoice.set(choice);
    this.oneOffChanged.emit({ voice: this.ref(), destination });
  }

  protected editWorkDraft(event: Event): void {
    const panel = this.panel();
    panel.draftVersion++;
    panel.draft.set((event.target as HTMLTextAreaElement).value);
  }

  protected decideProposal(requestId: string, decision: 'approve' | 'decline'): void {
    void this.routing?.decideProposal?.(this.ref(), requestId, decision);
  }

  protected async sendWork(): Promise<void> {
    const target = this.dispatchTarget();
    if (!this.canSendWork() || !target || !this.routing?.sendWork) return;
    const panel = this.panel();
    const version = panel.draftVersion;
    panel.sendingWork.set(true);
    panel.sendResult.set('sendingWork');
    const result = await this.routing
      .sendWork(this.ref(), target.chatRef, panel.draft())
      .catch(() => 'unknown' as const);
    panel.sendingWork.set(false);
    if (result !== 'unavailable' && panel.draftVersion === version) panel.draft.set('');
    panel.sendResult.set(
      result === 'unavailable' ? 'sendUnavailable' : result === 'unknown' ? 'sendUnknown' : undefined,
    );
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

  protected receiptTarget(delivery: DeliveryResult): VoiceWorkCandidate | undefined {
    return workChat(this.activity(), delivery.threadRef);
  }

  protected deliveryKey(delivery: DeliveryResult): string {
    return delivery.status === 'unknown' && delivery.reason === 'AWAITING_DISPATCH'
      ? 'chat.voiceConversationView.routing.awaiting'
      : deliveryLabels[delivery.status];
  }
}
