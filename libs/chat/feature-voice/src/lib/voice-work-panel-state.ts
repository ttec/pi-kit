import { Injectable, inject, signal } from '@angular/core';
import { VoiceConversationStore } from '@pi-kit/chat/data';
import type { VoiceChatRef } from '@pi-kit/protocol';
import { VoiceWorkRouting, sameVoiceRef, type VoiceWorkRef } from './voice-view-ports';

type TargetResult = Awaited<ReturnType<VoiceWorkRouting['setPersistentTarget']>> | 'saving';

class WorkPanelState {
  readonly targetResult = signal<TargetResult | undefined>(undefined);
  pendingTarget: VoiceWorkRef | undefined;
  readonly oneOffChoice = signal('');
  readonly draft = signal('');
  draftVersion = 0;
  readonly sendingWork = signal(false);
  readonly sendResult = signal<'sendingWork' | 'sendUnavailable' | 'sendUnknown' | undefined>(undefined);
}

@Injectable({ providedIn: 'root' })
export class VoiceWorkPanelState {
  private readonly routing = inject(VoiceWorkRouting, { optional: true });
  private readonly conversation = inject(VoiceConversationStore);
  private readonly panels = new Map<string, WorkPanelState>();

  for(ref: VoiceChatRef): WorkPanelState {
    const key = ref.instanceId + '/' + ref.voiceChatId;
    let state = this.panels.get(key);
    if (!state) {
      state = new WorkPanelState();
      this.panels.set(key, state);
    }
    return state;
  }

  async setTarget(ref: VoiceChatRef, target: VoiceWorkRef): Promise<void> {
    if (!this.routing) return;
    const panel = this.for(ref);
    if (panel.pendingTarget) return;
    panel.pendingTarget = target;
    panel.targetResult.set('saving');
    const result = await this.routing.setPersistentTarget(ref, target).catch(() => 'unknown' as const);
    if (result === 'unknown') {
      await this.reconcileTarget(ref, target);
      return;
    }
    if (result === 'confirmed') {
      this.refreshActiveContext(ref);
      await this.routing.refresh(ref).catch(() => false);
    }
    panel.pendingTarget = undefined;
    panel.targetResult.set(result);
  }

  async refresh(ref: VoiceChatRef): Promise<void> {
    if (!this.routing) return;
    const panel = this.for(ref);
    if (panel.targetResult() === 'saving') return;
    if (panel.pendingTarget) {
      await this.reconcileTarget(ref, panel.pendingTarget);
    } else {
      await this.routing.refresh(ref).catch(() => false);
    }
  }

  private async reconcileTarget(ref: VoiceChatRef, expected: VoiceWorkRef): Promise<void> {
    if (!this.routing) return;
    const panel = this.for(ref);
    panel.targetResult.set('saving');
    const ready = await this.routing.refresh(ref).catch(() => false);
    const current = this.routing.activity(ref).target;
    if (
      ready &&
      current.status === 'ready' &&
      current.chat.chatRef.instanceId === expected.instanceId &&
      current.chat.chatRef.threadId === expected.threadId
    ) {
      panel.pendingTarget = undefined;
      panel.targetResult.set('confirmed');
      this.refreshActiveContext(ref);
      return;
    }
    panel.targetResult.set('unknown');
  }

  private refreshActiveContext(ref: VoiceChatRef): void {
    if (sameVoiceRef(this.conversation.active()?.session.voiceChatRef, ref)) {
      void this.conversation.refreshActiveContext();
    }
  }
}
