import {
  redact,
  VoiceDebugStepSchema,
  VoiceProfileWorkActionSchema,
  VoiceThreadRefSchema,
  type RedactionPattern,
  type VoiceChatRef,
  type VoiceDebugEntry,
  type VoiceDebugPluginStep,
  type VoiceDebugStep,
} from '@pi-kit/protocol';

const maximumSessions = 8;
const maximumTurns = 64;
const maximumSteps = 12;
const maximumTurnBytes = 12 * 1024;
const maximumSessionBytes = 64 * 1024;
const retentionMs = 30 * 60 * 1000;
const stageOrder: Record<VoiceDebugStep['stage'], number> = {
  selection: 0,
  modelCall: 0,
  target: 1,
  dispatch: 2,
  reply: 3,
  noDispatch: 4,
  functionResult: 5,
};

export interface VoiceDebugScope {
  readonly runId: string;
  readonly surfaceId: string;
  readonly sessionId: string;
  readonly voiceChatRef: VoiceChatRef;
}

type DebugTurn = { source: VoiceDebugEntry['source']; id: string };
type DebugReadScope = Omit<VoiceDebugScope, 'sessionId'>;

class VoiceDebugSession {
  private readonly turns = new Map<string, VoiceDebugEntry>();
  private open = true;
  expiresAt: number;

  constructor(
    readonly scope: VoiceDebugScope,
    private readonly now: () => number,
  ) {
    this.expiresAt = this.now() + retentionMs;
  }

  add(turn: DebugTurn, step: VoiceDebugStep | undefined): void {
    if (!step || !this.open || this.expiresAt <= this.now()) return;
    const entry = this.entry(turn);
    if (entry.steps.length >= maximumSteps) return;
    const next = { ...entry, steps: [...entry.steps, step] };
    if (this.size(next) > maximumTurnBytes) return;
    this.put(turn, next);
  }

  link(turn: DebugTurn, messageId: string): void {
    if (!this.open || this.expiresAt <= this.now()) return;
    const entry = this.entry(turn);
    if (!entry.messageId) this.put(turn, { ...entry, messageId });
  }

  linked(turn: DebugTurn): boolean {
    return !!this.turns.get(`${turn.source}:${turn.id}`)?.messageId;
  }

  finish(): void {
    this.open = false;
  }

  discard(): void {
    this.finish();
    this.turns.clear();
  }

  entries(): VoiceDebugEntry[] {
    return [...this.turns.values()]
      .filter(({ messageId, steps }) => !!messageId || steps.length > 0)
      .map((entry) => ({
        ...entry,
        steps: [...entry.steps].sort((left, right) => stageOrder[left.stage] - stageOrder[right.stage]),
      }));
  }

  private entry(turn: DebugTurn): VoiceDebugEntry {
    return (
      this.turns.get(`${turn.source}:${turn.id}`) ?? {
        sessionId: this.scope.sessionId,
        source: turn.source,
        turnId: turn.id,
        steps: [],
      }
    );
  }

  private put(turn: DebugTurn, entry: VoiceDebugEntry): void {
    this.turns.set(`${turn.source}:${turn.id}`, entry);
    this.expiresAt = this.now() + retentionMs;
    let bytes = [...this.turns.values()].reduce((sum, value) => sum + this.size(value), 0);
    for (const [key, value] of this.turns) {
      if (this.turns.size <= maximumTurns && bytes <= maximumSessionBytes) break;
      bytes -= this.size(value);
      this.turns.delete(key);
    }
  }

  private size(entry: VoiceDebugEntry): number {
    return Buffer.byteLength(JSON.stringify(entry));
  }
}

/** Intentionally ephemeral. No persistence, logs, exports, or cross-surface lookup. */
export class VoiceDebugTrace {
  private readonly sessions = new Map<string, VoiceDebugSession>();

  constructor(private readonly now = Date.now) {}

  begin(scope?: VoiceDebugScope): VoiceDebugSession | undefined {
    if (!scope) return;
    this.expire();
    const key = `${scope.runId}:${scope.surfaceId}:${scope.sessionId}`;
    const known = this.sessions.get(key);
    if (known) return known;
    const session = new VoiceDebugSession(scope, this.now);
    this.sessions.set(key, session);
    if (this.sessions.size > maximumSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.discard(oldest);
    }
    return session;
  }

  history(scope: DebugReadScope): VoiceDebugEntry[] {
    this.expire();
    const recent = [...this.sessions.values()]
      .filter(
        ({ scope: owner }) =>
          owner.runId === scope.runId &&
          owner.surfaceId === scope.surfaceId &&
          owner.voiceChatRef.instanceId === scope.voiceChatRef.instanceId &&
          owner.voiceChatRef.voiceChatId === scope.voiceChatRef.voiceChatId,
      )
      .flatMap((session) => session.entries())
      .slice(-maximumTurns);
    const visible: VoiceDebugEntry[] = [];
    let bytes = 0;
    for (const entry of recent.reverse()) {
      bytes += Buffer.byteLength(JSON.stringify(entry));
      if (bytes > maximumSessionBytes) break;
      visible.push(entry);
    }
    return visible.reverse();
  }

  private expire(): void {
    const now = this.now();
    for (const [key, session] of this.sessions) if (session.expiresAt <= now) this.discard(key);
  }

  private discard(key: string): void {
    this.sessions.get(key)?.discard();
    this.sessions.delete(key);
  }
}

interface DebugRedaction {
  readonly secrets?: Iterable<string>;
  readonly patterns?: readonly RedactionPattern[];
}

const assignment =
  /(?:\b(?:authorization|password|passphrase|api[ _-]?key|secret|token|cookie)\b\s*["']?\s*[:=]|:\/\/[^/\s@]+:[^/\s@]+@)/iu;
const detailKeys = ['text', 'evidence', 'answer'] as const;
const nameKeys = ['thread', 'project', 'title', 'reference', 'branch'] as const;
const scalarKeys = [
  'choice',
  'clarificationId',
  'pendingId',
  'questionId',
  'targetUnresolved',
  'placement',
  'activation',
  'disposition',
  'strategy',
  'activate',
] as const;
const observedTools = new Set([
  'resolveWorkRequest',
  'answerWorkQuestion',
  'selectTarget',
  ...VoiceProfileWorkActionSchema.options.map(({ shape }) => shape.name.value),
]);

function safeText(value: unknown, redaction: DebugRedaction, maxBytes = 256): string | undefined {
  if (typeof value !== 'string' || !value.length) return;
  if (value.length > 64 * 1024 || assignment.test(value)) return '[redacted]';
  let text = value;
  for (const secret of redaction.secrets ?? []) if (secret) text = text.replaceAll(secret, '[redacted]');
  const patterns = (redaction.patterns ?? []).map((pattern) => ({ ...pattern, kind: 'custom', noTail: true }));
  text = redact(text, patterns).replace(/\[redacted(?: [^\]\n]+)?\]/gu, '[redacted]');
  const bytes = Buffer.from(text);
  return bytes.length <= maxBytes
    ? text
    : `${bytes
        .subarray(0, maxBytes - 6)
        .toString('utf8')
        .replace(/\uFFFD$/u, '')}…`;
}

function safeTarget(value: unknown, redaction: DebugRedaction): unknown {
  if (!value || typeof value !== 'object' || !('instanceId' in value) || !('threadId' in value)) return;
  const checked = VoiceThreadRefSchema.safeParse({
    instanceId: safeText(value.instanceId, redaction),
    threadId: safeText(value.threadId, redaction),
  });
  return checked.success ? checked.data : undefined;
}

const privateJsonKey =
  /^(?:authorization|cookie|credentials?|password|passphrase|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|headers|system[_-]?prompt|stack)$/iu;

function safeJsonValue(value: unknown, redaction: DebugRedaction, depth: number): unknown {
  if (typeof value === 'string') return safeText(value, redaction, 4096) ?? '';
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 8) return '[depth limit]';
  if (Array.isArray(value)) return value.map((item) => safeJsonValue(item, redaction, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const safeKey = safeText(key, redaction) ?? '';
      if (safeKey !== key || privateJsonKey.test(key)) return [safeKey, '[redacted]'];
      if (key === 'error' && item && typeof item === 'object' && 'code' in item)
        return [key, { code: safeText(item.code, redaction) }];
      return [key, safeJsonValue(item, redaction, depth + 1)];
    }),
  );
}

function safeJson(value: unknown, redaction: DebugRedaction) {
  const json = JSON.stringify(safeJsonValue(value, redaction, 0));
  return Buffer.byteLength(json) <= 4096 ? { json } : { omitted: 'tooLarge' };
}

function projectToolJson(observation: { json?: string; omitted?: string }, redaction: DebugRedaction) {
  if (observation.json === undefined) return { omitted: observation.omitted ?? 'invalidJson' };
  try {
    return safeJson(JSON.parse(observation.json), redaction);
  } catch {
    return { omitted: 'invalidJson' };
  }
}

function step(value: unknown): VoiceDebugStep | undefined {
  const parsed = VoiceDebugStepSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function projectVoiceDebugPluginStep(
  observation: VoiceDebugPluginStep,
  redaction: DebugRedaction,
): VoiceDebugStep | undefined {
  if (observation.stage === 'modelCall' || observation.stage === 'functionResult')
    return step({
      stage: observation.stage,
      call: observation.call,
      tool: safeText(observation.tool, redaction),
      ...projectToolJson(observation, redaction),
    });
  if (observation.stage === 'target')
    return step({
      stage: 'target',
      status: observation.status,
      ...(observation.status === 'verified'
        ? {
            targetRef: safeTarget(observation.targetRef, redaction),
            targetName: safeText(observation.targetName, redaction),
          }
        : {}),
    });
  if (observation.stage === 'selection')
    return step({
      stage: 'selection',
      decision: observation.decision,
      modelStage: observation.modelStage,
      ...(observation.tool && observedTools.has(observation.tool) ? { tool: observation.tool } : {}),
    });
  return step(observation);
}

export function projectVoiceDebugDispatch(
  action: Record<string, unknown>,
  redaction: DebugRedaction,
  verifiedName?: string,
): VoiceDebugStep | undefined {
  const args: Record<string, unknown> = {};
  for (const key of detailKeys) if (action[key] !== undefined) args[key] = safeText(action[key], redaction, 4096);
  for (const key of nameKeys) if (action[key] !== undefined) args[key] = safeText(action[key], redaction);
  for (const key of scalarKeys) {
    const value = action[key];
    if (value !== undefined && (typeof value !== 'string' || value === safeText(value, redaction))) args[key] = value;
  }
  if (action['targetRef'] !== undefined) args['targetRef'] = safeTarget(action['targetRef'], redaction);
  return step({
    stage: 'dispatch',
    action: safeText(action['name'], redaction),
    args,
    ...(verifiedName ? { targetName: safeText(verifiedName, redaction) } : {}),
  });
}

export function projectVoiceDebugReply(
  result: Record<string, unknown>,
  redaction: DebugRedaction,
): VoiceDebugStep | undefined {
  const error = result['error'];
  const stages = result['stages'];
  return step({
    stage: 'reply',
    ...safeJson(result, redaction),
    status: safeText(result['status'], redaction),
    ...(error && typeof error === 'object' && 'code' in error ? { reason: safeText(error.code, redaction) } : {}),
    ...(result['message'] === undefined ? {} : { result: safeText(result['message'], redaction, 4096) }),
    ...(result['threadRef'] === undefined ? {} : { targetRef: safeTarget(result['threadRef'], redaction) }),
    ...(result['threadTitle'] === undefined ? {} : { targetName: safeText(result['threadTitle'], redaction) }),
    ...(stages && typeof stages === 'object'
      ? {
          stages: Object.fromEntries(
            Object.entries(stages).filter(([key]) => ['creation', 'placement', 'activation', 'delivery'].includes(key)),
          ),
        }
      : {}),
  });
}
