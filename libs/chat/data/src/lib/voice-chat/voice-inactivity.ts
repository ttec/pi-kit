import type { VoicePluginPolicy } from '@pi-kit/protocol';

/** A countdown consumes only healthy audio time, and advances independently of control heartbeats. */
export function voiceInactivity(policy: VoicePluginPolicy, activityAt: number, now: number) {
  const startsAt = activityAt + policy.inactivitySeconds * 1000;
  const endsAt = startsAt + policy.countdownSeconds * 1000;
  if (now >= endsAt) return { expired: true } as const;
  if (now < startsAt) return { expired: false, wait: startsAt - now } as const;
  const seconds = Math.ceil((endsAt - now) / 1000);
  return { expired: false, seconds, wait: endsAt - now - (seconds - 1) * 1000 } as const;
}
