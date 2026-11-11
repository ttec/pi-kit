import type { ThreadRef } from '@pi-kit/protocol';

export type ConfirmedVoiceOperation =
  | { op: 'archive' | 'delete'; disposition: 'keep' | 'remove' }
  | { op: 'merge' | 'handoff' }
  | { op: 'sync'; strategy: 'merge' | 'rebase' }
  | { op: 'move' | 'branch'; branch: string };

export type AuthorizedConfirmedVoiceIntent = { threadRef: ThreadRef } & ConfirmedVoiceOperation;
