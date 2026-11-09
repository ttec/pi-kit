import type { AgentMessage } from '@earendil-works/pi-agent-core' with { 'resolution-mode': 'import' };
import type { AgentSession } from '@earendil-works/pi-coding-agent' with { 'resolution-mode': 'import' };

type QueuePair<T> = { steering: T[]; followUp: T[] };

export interface SdkQueueState {
  messages: QueuePair<AgentMessage>;
  texts: QueuePair<string>;
}

type CoreQueue = { messages: AgentMessage[] };
type SessionMirror = { _steeringMessages: string[]; _followUpMessages: string[] };
const queueMethods = ['enqueue', 'peek', 'drain', 'clear'] as const;

function writableValue(target: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor?.writable ? descriptor.value : undefined;
}

function watchPrototypeMethods(target: object, keys: readonly string[]): (() => boolean) | undefined {
  const prototype = Object.getPrototypeOf(target);
  if (!prototype) return;
  const methods = keys.map((key) => writableValue(prototype, key));
  if (methods.some((method) => typeof method !== 'function')) return;
  return () =>
    Object.getPrototypeOf(target) === prototype &&
    keys.every((key, index) => !Object.hasOwn(target, key) && writableValue(prototype, key) === methods[index]);
}

function plainArray<T>(value: unknown): T[] | undefined {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype ? value : undefined;
}

function sameItems<T>(current: T[], expected: T[]): boolean {
  return current.length === expected.length && current.every((item, index) => item === expected[index]);
}

export function sameSdkQueue(current: SdkQueueState, expected: SdkQueueState): boolean {
  return (
    sameItems(current.messages.steering, expected.messages.steering) &&
    sameItems(current.messages.followUp, expected.messages.followUp) &&
    sameItems(current.texts.steering, expected.texts.steering) &&
    sameItems(current.texts.followUp, expected.texts.followUp)
  );
}

/** The attested SDK drains these exact references synchronously before handing them to its loop. */
export class SdkQueueStorage {
  static attach(session: AgentSession): SdkQueueStorage | undefined {
    const agent = session.agent;
    const steering = writableValue(agent, 'steeringQueue') as CoreQueue | undefined;
    const followUp = writableValue(agent, 'followUpQueue') as CoreQueue | undefined;
    if (!steering || !followUp || steering === followUp) return;
    if (Object.getPrototypeOf(steering) !== Object.getPrototypeOf(followUp)) return;
    const steeringIntact = watchPrototypeMethods(steering, queueMethods);
    const followUpIntact = watchPrototypeMethods(followUp, queueMethods);
    const pollIntact = watchPrototypeMethods(agent, ['continue', 'createLoopConfig']);
    const previewIntact = watchPrototypeMethods(session, ['_getPendingBoundaryMessages', '_buildBoundaryContext']);
    if (!steeringIntact || !followUpIntact || !pollIntact || !previewIntact) return;
    const intact = () =>
      session.agent === agent &&
      writableValue(agent, 'steeringQueue') === steering &&
      writableValue(agent, 'followUpQueue') === followUp &&
      steeringIntact() &&
      followUpIntact() &&
      pollIntact() &&
      previewIntact();
    const storage = new SdkQueueStorage(session as unknown as SessionMirror, { steering, followUp }, intact);
    return storage.read() ? storage : undefined;
  }

  private constructor(
    private readonly session: SessionMirror,
    private readonly core: { steering: CoreQueue; followUp: CoreQueue },
    private readonly intact: () => boolean,
  ) {}

  read(): SdkQueueState | undefined {
    if (!this.intact()) return;
    const steering = plainArray<AgentMessage>(writableValue(this.core.steering, 'messages'));
    const followUp = plainArray<AgentMessage>(writableValue(this.core.followUp, 'messages'));
    const steerTexts = plainArray<string>(writableValue(this.session, '_steeringMessages'));
    const followUpTexts = plainArray<string>(writableValue(this.session, '_followUpMessages'));
    if (
      !steering ||
      !followUp ||
      !steerTexts ||
      !followUpTexts ||
      steering === followUp ||
      steerTexts === followUpTexts
    )
      return;
    return {
      messages: { steering: [...steering], followUp: [...followUp] },
      texts: { steering: [...steerTexts], followUp: [...followUpTexts] },
    };
  }

  /** Installs a prepared view without invoking the SDK or any queue listeners. */
  replace(expected: SdkQueueState, next: SdkQueueState): boolean {
    const current = this.read();
    if (!current || !sameSdkQueue(current, expected)) return false;
    const messages = { steering: [...next.messages.steering], followUp: [...next.messages.followUp] };
    const texts = { steering: [...next.texts.steering], followUp: [...next.texts.followUp] };
    this.core.steering.messages = messages.steering;
    this.core.followUp.messages = messages.followUp;
    this.session._steeringMessages = texts.steering;
    this.session._followUpMessages = texts.followUp;
    return true;
  }
}
