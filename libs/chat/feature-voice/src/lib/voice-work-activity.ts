import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import { Language, TranslocoPipe } from '@pi-kit/i18n';
import { WORK_DELIVERY_LIMITS, type DeliveryResult, type VoiceChatRef } from '@pi-kit/protocol';
import {
  sameVoiceRef,
  VoiceWorkRouting,
  type VoiceOneOffSelection,
  type VoiceWorkCandidate,
  type VoiceWorkRef,
} from './voice-view-ports';
import { deliveryLabels, workChat, workKey } from './voice-work-presentation';

const routingStatus = {
  unavailable: 'chat.voiceConversationView.routing.unavailable',
  revoked: 'chat.voiceConversationView.routing.revoked',
  unknown: 'chat.voiceConversationView.routing.unknown',
  confirmed: 'chat.voiceConversationView.routing.confirmed',
  saving: 'chat.voiceConversationView.routing.saving',
} as const;

const assignmentLabels = {
  selected: 'chat.voiceConversationView.routing.selected',
  read: 'chat.voiceConversationView.routing.read',
  delegated: 'chat.voiceConversationView.routing.delegated',
} as const;

const workOutcomeLabels = {
  finished: 'chat.voiceConversationView.routing.finished',
  error: 'chat.voiceConversationView.routing.workError',
  aborted: 'chat.voiceConversationView.routing.aborted',
} as const;

const workActivityLabels = {
  idle: 'chat.voiceConversationView.routing.idle',
  running: 'chat.voiceConversationView.routing.running',
  waiting: 'chat.voiceConversationView.routing.waiting',
} as const;

const creationLabels = {
  pending: 'chat.voiceConversationView.routing.creatingWork',
  unknown: 'chat.voiceConversationView.routing.creationUnknown',
  unavailable: 'chat.voiceConversationView.routing.creationUnavailable',
  created: 'chat.voiceConversationView.routing.createdWork',
} as const;

const proposalLabels = {
  pending: 'chat.voiceConversationView.routing.proposalPending',
  declined: 'chat.voiceConversationView.routing.proposalDeclined',
  recorded: 'chat.voiceConversationView.routing.proposalRecorded',
  unknown: 'chat.voiceConversationView.routing.proposalUnknown',
} as const;

const lastActionLabels = {
  select: 'chat.voiceConversationView.routing.lastSelect',
  read: 'chat.voiceConversationView.routing.lastRead',
  handoff: 'chat.voiceConversationView.routing.lastHandoff',
} as const;

@Component({
  selector: 'pk-voice-work-activity',
  imports: [TranslocoPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="voice-work" aria-labelledby="voice-work-heading">
      <h2 class="text-base font-semibold" id="voice-work-heading">
        {{ 'chat.voiceConversationView.routing.heading' | transloco }}
      </h2>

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
                    {{ work.target.chat.instanceName }} · {{ work.target.chat.projectName }}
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
          @if (canCreate()) {
            @let creation = work.creation;
            @let locked = creation?.status === 'pending' || creation?.status === 'unknown';
            <div class="space-y-2">
              <h3 class="text-sm font-semibold">{{ 'chat.voiceConversationView.routing.createWork' | transloco }}</h3>
              <p class="text-sm opacity-80">{{ 'chat.voiceConversationView.routing.createWorkHelp' | transloco }}</p>
              <label for="voice-work-title" class="block text-sm">
                {{ 'chat.voiceConversationView.routing.workTitle' | transloco }}
              </label>
              <input
                id="voice-work-title"
                type="text"
                class="input input-sm w-full min-w-0"
                maxlength="200"
                [disabled]="locked"
                [value]="locked ? creation.title : workTitle()"
                (input)="editWorkTitle($event)"
              />
              <button
                type="button"
                class="btn btn-sm"
                [disabled]="creation?.status === 'pending'"
                (click)="createWork()"
              >
                {{
                  (creation?.status === 'unknown'
                    ? 'chat.voiceConversationView.routing.checkCreation'
                    : 'chat.voiceConversationView.routing.createWork'
                  ) | transloco
                }}
              </button>
              @if (creation) {
                <p class="text-sm" role="status">{{ creationStatus[creation.status] | transloco }}</p>
                @if (creation.status === 'created') {
                  <button type="button" class="btn btn-sm btn-ghost" (click)="openWork(creation.target)">
                    {{ 'chat.voiceConversationView.routing.open' | transloco }}
                  </button>
                }
              }
            </div>
          }
          <div class="space-y-2">
            <h3 class="text-sm font-semibold">{{ 'chat.voiceConversationView.routing.current' | transloco }}</h3>
            @if (work.target.status === 'ready') {
              <p data-testid="voice-current-target" class="text-sm wrap-anywhere">{{ work.target.chat.title }}</p>
              <p class="text-xs opacity-75 wrap-anywhere">
                {{ work.target.chat.instanceName }} · {{ work.target.chat.projectName }}
              </p>
            } @else if (work.target.status === 'none') {
              <p data-testid="voice-current-target" class="text-sm opacity-80">
                {{ 'chat.voiceConversationView.routing.currentNone' | transloco }}
              </p>
            } @else {
              <p data-testid="voice-current-target" class="text-sm">
                {{ statusLabels[work.target.status] | transloco }}
              </p>
            }
            @if (work.canSetTarget === false) {
              <p class="text-sm opacity-80">{{ 'chat.voiceConversationView.routing.startToSetTarget' | transloco }}</p>
            }
            <label class="block text-sm" for="voice-target-select">{{
              'chat.voiceConversationView.routing.change' | transloco
            }}</label>
            <select
              id="voice-target-select"
              class="select select-sm w-full min-w-0"
              data-testid="voice-target-select"
              [value]="targetChoice()"
              [disabled]="targetLocked()"
              (change)="chooseTarget($event)"
            >
              <option value="">{{ 'chat.voiceConversationView.routing.choose' | transloco }}</option>
              @for (chat of work.candidates; track key(chat.chatRef)) {
                <option [value]="key(chat.chatRef)">
                  {{ chat.title }} · {{ chat.instanceName }} · {{ chat.projectName }}
                </option>
              }
            </select>
            <button
              type="button"
              class="btn btn-sm"
              data-testid="voice-set-target"
              [disabled]="targetLocked() || !candidate(targetChoice()) || currentKey() === targetChoice()"
              (click)="saveTarget()"
            >
              {{ 'chat.voiceConversationView.routing.save' | transloco }}
            </button>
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
                  {{ chat.title }} · {{ chat.instanceName }} · {{ chat.projectName }}
                </option>
              }
            </select>
            @if (staleOneOff()) {
              <p class="text-sm" role="status">{{ 'chat.voiceConversationView.routing.staleChoice' | transloco }}</p>
            }
            @if (work.canDelegate === true) {
              @if (dispatchTarget(); as target) {
                <p class="text-sm wrap-anywhere">
                  {{ 'chat.voiceConversationView.routing.sendTo' | transloco }} {{ target.title }} ·
                  {{ target.instanceName }} · {{ target.projectName }}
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
            <h3 class="text-sm font-semibold">{{ 'chat.voiceConversationView.routing.assignments' | transloco }}</h3>
            @if (work.inactiveAssignments?.length) {
              <label class="mt-2 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  class="checkbox checkbox-sm"
                  [checked]="showInactive()"
                  (change)="toggleInactive($event)"
                />
                {{ 'chat.voiceConversationView.routing.showInactive' | transloco }}
              </label>
            }
            @if (visibleAssignments().length) {
              <ul class="voice-rows">
                @for (item of visibleAssignments(); track key(item.chat.chatRef)) {
                  <li class="wrap-anywhere">
                    <button
                      class="link link-hover text-start text-sm font-medium"
                      type="button"
                      (click)="openWork(item.chat.chatRef)"
                    >
                      {{ item.chat.title }}
                    </button>
                    <p class="text-xs opacity-75">{{ item.chat.instanceName }} · {{ item.chat.projectName }}</p>
                    <p class="text-sm">
                      {{ assignments[item.use] | transloco }}
                      @if (item.isCurrent) {
                        <span class="badge badge-outline badge-sm">{{
                          'chat.voiceConversationView.routing.currentBadge' | transloco
                        }}</span>
                      }
                    </p>
                    <p class="mt-1 text-sm">
                      <span class="badge badge-sm badge-outline" [class.badge-success]="item.chat.status.runActive">
                        {{ workStatuses[item.chat.status.activity] | transloco }}
                      </span>
                    </p>
                    @if (item.chat.status.queuedCount) {
                      <p class="text-sm">
                        {{
                          'chat.voiceConversationView.routing.queueCount'
                            | transloco: { count: item.chat.status.queuedCount }
                        }}
                      </p>
                    }
                    <p class="mt-1 text-sm opacity-80">
                      {{
                        lastActions[item.lastSuccessfulAction.kind]
                          | transloco: { date: date(item.lastSuccessfulAction.at) }
                      }}
                    </p>
                    @if (item.use === 'delegated') {
                      <p class="mt-2 text-sm font-medium">
                        {{ 'chat.voiceConversationView.routing.handoffText' | transloco }}
                      </p>
                      <p class="mt-1 text-sm whitespace-pre-wrap" [textContent]="item.lastHandoff.text"></p>
                    }
                  </li>
                }
              </ul>
            } @else {
              <p class="mt-1 text-sm opacity-80">
                {{ 'chat.voiceConversationView.routing.noAssignments' | transloco }}
              </p>
            }
          </div>

          <div>
            <h3 class="text-sm font-semibold">{{ 'chat.voiceConversationView.routing.deliveries' | transloco }}</h3>
            @if (work.receipts.length) {
              <ul class="voice-rows">
                @for (item of work.receipts; track item.delivery.requestId + '/' + key(item.delivery.threadRef)) {
                  <li class="wrap-anywhere" data-testid="voice-work-receipt">
                    @if (receiptTarget(item.delivery); as chat) {
                      <p class="text-sm font-medium">{{ chat.title }}</p>
                      <p class="text-xs opacity-75">{{ chat.instanceName }} · {{ chat.projectName }}</p>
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
    </section>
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
  private readonly conversation = inject(VoiceConversationStore);
  private readonly destroyRef = inject(DestroyRef);
  private readonly language = inject(Language);
  private readonly dateFormat = computed(
    () => new Intl.DateTimeFormat(this.language.locale(), { dateStyle: 'medium', timeStyle: 'short' }),
  );
  protected readonly activity = computed(() => this.routing?.activity(this.ref()));
  protected readonly targetChoice = signal('');
  protected readonly oneOffChoice = signal('');
  protected readonly targetResult = signal<keyof typeof routingStatus | undefined>(undefined);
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
  protected readonly canCreate = () => !!this.routing?.createWork;
  protected readonly workTitle = signal('');
  protected readonly creationStatus = creationLabels;
  protected readonly proposalStatus = proposalLabels;
  protected readonly workDraft = signal('');
  private workDraftVersion = 0;
  private readonly sendingWork = signal(false);
  protected readonly workSendStatus = signal<
    | 'chat.voiceConversationView.routing.sendingWork'
    | 'chat.voiceConversationView.routing.sendUnavailable'
    | 'chat.voiceConversationView.routing.sendUnknown'
    | undefined
  >(undefined);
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
      !this.sendingWork() &&
      !!this.workDraft().trim() &&
      new TextEncoder().encode(this.workDraft()).length <= WORK_DELIVERY_LIMITS.textBytes,
  );
  protected readonly showInactive = signal(false);
  protected readonly visibleAssignments = computed(() => {
    const work = this.activity();
    if (!work) return [];
    return this.showInactive() ? [...work.assignments, ...(work.inactiveAssignments ?? [])] : work.assignments;
  });
  protected readonly workStatuses = workActivityLabels;
  protected readonly lastActions = lastActionLabels;
  protected readonly key = workKey;
  protected readonly statusLabels = routingStatus;
  protected readonly assignments = assignmentLabels;
  protected readonly outcomes = workOutcomeLabels;

  protected candidate(key: string): VoiceWorkCandidate | undefined {
    return this.activity()?.candidates.find((chat) => workKey(chat.chatRef) === key);
  }

  protected chooseTarget(event: Event): void {
    if (!this.targetLocked()) this.targetChoice.set((event.target as HTMLSelectElement).value);
  }

  protected chooseOneOff(event: Event): void {
    const activity = this.activity();
    if (activity?.access !== 'ready' || activity.canDelegate === false) return;
    const choice = (event.target as HTMLSelectElement).value;
    const destination = this.candidate(choice)?.chatRef;
    if (choice && !destination) return;
    this.oneOffChoice.set(choice);
    this.oneOffChanged.emit({ voice: this.ref(), destination });
  }

  protected editWorkDraft(event: Event): void {
    this.workDraftVersion++;
    this.workDraft.set((event.target as HTMLTextAreaElement).value);
  }

  protected editWorkTitle(event: Event): void {
    this.workTitle.set((event.target as HTMLInputElement).value);
  }

  protected async createWork(): Promise<void> {
    const ref = this.ref();
    const title = this.workTitle();
    await this.routing?.createWork?.(ref, title);
    if (
      !this.destroyRef.destroyed &&
      sameVoiceRef(this.ref(), ref) &&
      this.workTitle() === title &&
      this.routing?.activity(ref).creation?.status === 'created'
    )
      this.workTitle.set('');
  }

  protected decideProposal(requestId: string, decision: 'approve' | 'decline'): void {
    void this.routing?.decideProposal?.(this.ref(), requestId, decision);
  }

  protected async sendWork(): Promise<void> {
    const target = this.dispatchTarget();
    if (!this.canSendWork() || !target || !this.routing?.sendWork) return;
    const version = this.workDraftVersion;
    const ref = this.ref();
    this.sendingWork.set(true);
    this.workSendStatus.set('chat.voiceConversationView.routing.sendingWork');
    const result = await this.routing.sendWork(ref, target.chatRef, this.workDraft()).catch(() => 'unknown' as const);
    if (this.destroyRef.destroyed) return;
    this.sendingWork.set(false);
    if (!sameVoiceRef(this.ref(), ref)) return;
    if (result !== 'unavailable' && this.workDraftVersion === version) this.workDraft.set('');
    this.workSendStatus.set(
      result === 'unavailable'
        ? 'chat.voiceConversationView.routing.sendUnavailable'
        : result === 'unknown'
          ? 'chat.voiceConversationView.routing.sendUnknown'
          : undefined,
    );
  }

  protected async saveTarget(): Promise<void> {
    const selected = this.candidate(this.targetChoice());
    if (this.targetLocked() || !selected || this.currentKey() === workKey(selected.chatRef) || !this.routing) return;
    const ref = this.ref();
    this.targetResult.set('saving');
    const result = await this.routing.setPersistentTarget(ref, selected.chatRef).catch(() => 'unknown' as const);
    if (result === 'confirmed' && sameVoiceRef(this.conversation.active()?.session.voiceChatRef, ref)) {
      void this.conversation.refreshActiveContext();
    }
    if (!this.destroyRef.destroyed) this.targetResult.set(result);
  }

  protected refresh(): void {
    if (this.targetResult() === 'saving') return;
    this.targetResult.set(undefined);
    this.routing?.refresh(this.ref());
  }

  protected openWork(ref: VoiceWorkRef): void {
    this.routing?.openWork(ref);
  }

  protected receiptTarget(delivery: DeliveryResult): VoiceWorkCandidate | undefined {
    return workChat(this.activity(), delivery.threadRef);
  }

  protected toggleInactive(event: Event): void {
    this.showInactive.set((event.target as HTMLInputElement).checked);
  }

  protected date(value: string): string {
    return this.dateFormat().format(new Date(value));
  }

  protected deliveryKey(delivery: DeliveryResult): string {
    return delivery.status === 'unknown' && delivery.reason === 'AWAITING_DISPATCH'
      ? 'chat.voiceConversationView.routing.awaiting'
      : deliveryLabels[delivery.status];
  }
}
