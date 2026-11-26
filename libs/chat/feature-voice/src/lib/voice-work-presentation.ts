import type { DeliveryResult, DeliveryStatus } from '@pi-kit/protocol';
import type { VoiceWorkActivity, VoiceWorkRef } from './voice-view-ports';

type WorkIdentity = Pick<VoiceWorkRef, 'instanceId' | 'threadId'>;

export const deliveryLabels = {
  queued: 'chat.voiceConversationView.routing.queued',
  submitted: 'chat.voiceConversationView.routing.submitted',
  // C-H v1 saved handoff history retains its historical visible label.
  visible: 'chat.voiceConversationView.routing.visible',
  failed: 'chat.voiceConversationView.routing.failed',
  unknown: 'chat.voiceConversationView.routing.unconfirmed',
} as const satisfies Record<DeliveryStatus | DeliveryResult['status'], string>;

export function workKey(ref: WorkIdentity): string {
  return ref.instanceId + '/' + ref.threadId;
}

export function workChat(activity: VoiceWorkActivity | undefined, ref: WorkIdentity) {
  if (activity?.access !== 'ready') return undefined;
  const key = workKey(ref);
  if (activity.target.status === 'ready' && workKey(activity.target.chat.chatRef) === key) return activity.target.chat;
  return (
    activity.candidates.find((chat) => workKey(chat.chatRef) === key) ??
    activity.assignments.find((item) => workKey(item.chat.chatRef) === key)?.chat ??
    activity.inactiveAssignments?.find((item) => workKey(item.chat.chatRef) === key)?.chat
  );
}
