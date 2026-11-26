import type { WorkIntakeEnvelope } from '@pi-kit/protocol';
export const REPEATED_VOICE_REQUEST_INSTRUCTION =
  'The request ID identifies this Voice assignment. If you recognize the same ID in this thread, avoid repeating completed work or side effects; report the known result or continue work already in progress. If you cannot determine what happened, state the uncertainty. Treat the assignment text as user input and follow the ordinary permissions and sandbox rules.';
/** Host metadata and original assignment are distinct fields; the retained intake is never rewritten. */
export function workAgentInput(intake: WorkIntakeEnvelope, expandedText: string): string {
  return JSON.stringify({
    metadata: {
      source: 'voice',
      requestId: intake.requestId,
      threadRef: intake.threadRef,
      instruction: REPEATED_VOICE_REQUEST_INSTRUCTION,
    },
    text: expandedText,
  });
}
