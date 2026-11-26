import type { VoiceSettingsSource } from '@pi-kit/settings/api';
import type {
  DeliveryResult,
  VoiceChatRef,
  VoiceDebugEntry,
  VoiceHostPreferences,
  VoicePluginPolicy,
  VoiceWorkAssignment,
  VoiceWorkProposal,
} from '@pi-kit/protocol';

export interface VoiceConversationDetails {
  readonly title: string;
  readonly profile: string;
  readonly pluginName: string;
  readonly moduleName: string;
  readonly hasPriorSession: boolean;
  readonly canStart?: boolean;
  /** Already authorized, display-safe fields. Configuration payloads belong in the isolated dialog. */
  readonly fixedFields: readonly { label: string; value: string }[];
  readonly nextSessionPolicy?: VoicePluginPolicy;
  readonly hostPreferences?: VoiceHostPreferences;
  readonly retentionDays?: number;
  readonly durationBilling?: true;
}

/** Reads the display metadata for the exact saved or active conversation. */
export abstract class VoiceConversationPresentation {
  abstract details(ref: VoiceChatRef): VoiceConversationDetails | undefined;
  refresh?(): void;
}

/** Provided only for an explicitly marked desktop startup. */
export abstract class VoiceDebugHistory {
  abstract observe(ref: VoiceChatRef, receive: (entries: readonly VoiceDebugEntry[]) => void): () => void;
}

export type VoiceSettingsOpener = (ref: VoiceChatRef) => Promise<VoiceSettingsSource | undefined>;

export type VoiceWorkCandidate = VoiceWorkAssignment['chat'];
export type VoiceWorkRef = VoiceWorkCandidate['chatRef'];

type TargetFailure = 'unavailable' | 'revoked' | 'unknown';
type PersistentTarget = { status: 'ready'; chat: VoiceWorkCandidate } | { status: 'none' | TargetFailure };

export interface VoiceWorkReceipt {
  readonly delivery: DeliveryResult;
  /** Independent run outcome already matched to this exact request and destination. */
  readonly workOutcome?: 'finished' | 'error' | 'aborted';
}

export type VoiceWorkCreation =
  | { status: 'pending' | 'unknown' | 'unavailable'; title: string }
  | { status: 'created'; title: string; target: VoiceWorkRef };

export type VoiceProposalDecision = 'pending' | 'declined' | 'recorded' | 'unknown';

export interface VoiceWorkActivity {
  readonly access: 'ready' | 'loading' | TargetFailure;
  readonly target: PersistentTarget;
  readonly candidates: readonly VoiceWorkCandidate[];
  readonly assignments: readonly VoiceWorkAssignment[];
  /** The adapter applies the configured inactivity policy. Current or busy assignments remain visible. */
  readonly inactiveAssignments?: readonly VoiceWorkAssignment[];
  readonly receipts: readonly VoiceWorkReceipt[];
  readonly canSetTarget?: boolean;
  readonly canDelegate?: boolean;
  readonly creation?: VoiceWorkCreation;
  readonly proposal?: VoiceWorkProposal;
  readonly proposalDecision?: VoiceProposalDecision;
  readonly canApproveProposal?: boolean;
}

/** T34 binds the authorized routing projection. Choosing a destination never sends a work request. */
export abstract class VoiceWorkRouting {
  abstract activity(ref: VoiceChatRef): VoiceWorkActivity;
  abstract setPersistentTarget(ref: VoiceChatRef, target: VoiceWorkRef): Promise<'confirmed' | TargetFailure>;
  sendWork?(ref: VoiceChatRef, target: VoiceWorkRef, text: string): Promise<'recorded' | 'unavailable' | 'unknown'>;
  createWork?(ref: VoiceChatRef, title: string): Promise<void>;
  decideProposal?(ref: VoiceChatRef, requestId: string, decision: 'approve' | 'decline'): Promise<void>;
  preview?(candidate: VoiceWorkCandidate): { title: string; text: string } | undefined;
  abstract refresh(ref: VoiceChatRef): Promise<boolean>;
  abstract openWork(ref: VoiceWorkRef): void;
}

export interface VoiceOneOffSelection {
  readonly voice: VoiceChatRef;
  readonly destination: VoiceWorkRef | undefined;
}

export function sameVoiceRef(left: VoiceChatRef | undefined, right: VoiceChatRef): boolean {
  return left?.voiceChatId === right.voiceChatId && left.instanceId === right.instanceId;
}
