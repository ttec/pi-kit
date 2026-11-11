import type { ThreadRef } from '@pi-kit/protocol';

type Destination = { kind: 'current'; project?: string } | { kind: 'named'; name: string; project?: string };
export type VoiceWorkTarget = Destination | { kind: 'pinned'; ref: ThreadRef; project?: string };
export type VoiceSendDestination = VoiceWorkTarget;

export type VoiceWorkIntent =
  | {
      op: 'create';
      title?: string;
      project?: string;
      worktree: boolean;
      text?: string;
      activation?: 'activate' | 'ask';
      targetRevision?: string;
    }
  | { op: 'send'; target: VoiceSendDestination; text: string }
  | { op: 'rename'; target: VoiceWorkTarget; title: string }
  | { op: 'focus' | 'fork' | 'clone' | 'restore'; target: VoiceWorkTarget };

export type VoiceRoutineOp = VoiceWorkIntent['op'];
