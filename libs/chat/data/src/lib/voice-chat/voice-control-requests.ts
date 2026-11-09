import { VOICE_SESSION_LIMITS, type SessionRef, type VoiceChatRef } from '@pi-kit/protocol';
import type { VoiceConversationControl } from './voice-conversation-ports';

export const startMs = VOICE_SESSION_LIMITS.startingSeconds * 1000;
export const endMs = VOICE_SESSION_LIMITS.endingSeconds.max * 1000;
export const heartbeatMs = VOICE_SESSION_LIMITS.heartbeatIntervalSeconds * 1000;
export const heartbeatTimeoutMs = VOICE_SESSION_LIMITS.heartbeatTimeoutSeconds * 1000;
const pollMs = 250;

export function sameVoiceChat(left: VoiceChatRef, right: VoiceChatRef): boolean {
  return left.instanceId === right.instanceId && left.voiceChatId === right.voiceChatId;
}

export function sameSession(left: SessionRef, right: SessionRef): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.generation === right.generation &&
    sameVoiceChat(left.voiceChatRef, right.voiceChatRef)
  );
}

export class VoiceDeadline extends Error {}

/** Bounds the caller even when an adapter cannot abort the underlying operation immediately. */
export function bounded<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  ms: number,
  parent?: AbortSignal,
): Promise<T> {
  if (parent?.aborted) return Promise.reject(parent.reason);
  const controller = new AbortController();
  const abort = () => controller.abort(parent?.reason);
  parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new VoiceDeadline()), Math.max(0, ms));
  const cancelled = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  return Promise.race([
    Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return operation(controller.signal);
    }),
    cancelled,
  ]).finally(() => {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  });
}

export function pause(signal: AbortSignal, ms = pollMs): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** Replay the same end ID to observe retirement of the exact session. C-L terminal status does not expose a save receipt. */
export async function endOnServer(
  control: VoiceConversationControl,
  session: SessionRef,
  params: Parameters<VoiceConversationControl['end']>[1],
  lifetime: AbortSignal,
): Promise<'endFailed' | 'endTimedOut' | undefined> {
  let deadline = Date.now() + endMs;
  do {
    const reply = await bounded((signal) => control.end(session, params, signal), deadline - Date.now(), lifetime);
    if (!reply.ok || reply.result.endId !== params.endId || !sameSession(session, reply.result.status.session))
      return 'endFailed';
    if (reply.result.status.state === 'failed') return 'endFailed';
    if (reply.result.status.state === 'ended') return Date.now() >= deadline ? 'endTimedOut' : undefined;
    if ('endingDeadline' in reply.result) deadline = Math.min(deadline, Date.parse(reply.result.endingDeadline));
    if (Date.now() >= deadline) return 'endTimedOut';
    await pause(lifetime, Math.min(pollMs, deadline - Date.now()));
  } while (Date.now() < deadline);
  return 'endTimedOut';
}
