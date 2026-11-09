import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { type BigIntStats, closeSync, fstatSync, fsyncSync, openSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentSession } from '@earendil-works/pi-coding-agent' with { 'resolution-mode': 'import' };
import type { AgentContext, AgentEvent, AgentMessage, AgentRequestUpdate } from '@earendil-works/pi-agent-core' with {
  'resolution-mode': 'import',
};
import type { QueueKind } from '@pi-kit/protocol';
import type { PiModule } from './load-pi';
import { SdkQueueStorage } from './sdk-queue-storage';
import { QueueStaleError } from './session-queue';
import { WorkSdkQueue, type PiQueueChange, type PiQueueEditor, type PiQueueIdentity } from './work-sdk-queue';

export interface PiSavedUserEntry {
  messageId: string;
  sessionId: string;
  sessionFile: string;
  messageDigest: string;
  visibleAt: string;
}

/** All authority stays in the host closures. The SDK sees only its ordinary prompt arguments. */
export interface PiWorkInvocation {
  queueEntryId: string;
  queueIdentity?: PiQueueIdentity;
  signal: AbortSignal;
  enterSdk(): void;
  assertSdkCurrent(): void;
  submitted(): void;
  accepted(): void;
  handled(): void;
  assertBoundOwner(afterAppend: boolean): void;
  appended(entry: PiSavedUserEntry): void;
}

type Method = 'prompt' | QueueKind;
type SavedMessage = Parameters<AgentSession['sessionManager']['appendMessage']>[0];
type UserMessage = Extract<SavedMessage, { role: 'user' }>;
type PromptOptions = NonNullable<Parameters<AgentSession['prompt']>[1]>;
type QueueImages = Parameters<AgentSession['steer']>[1];
type AsyncMethod = (...args: unknown[]) => Promise<unknown>;
type RunnableTool = NonNullable<AgentContext['tools']>[number];
const guardedWrites = [
  'appendCompaction',
  'appendContextEdit',
  'appendCustomEntry',
  'appendCustomMessageEntry',
  'appendModelChange',
  'appendThinkingLevelChange',
  'appendUsage',
] as const;
type EffectManager = Pick<AgentSession['sessionManager'], (typeof guardedWrites)[number]>;
type ModelRuntime = AgentSession['modelRuntime'];
type Provider = NonNullable<ReturnType<ModelRuntime['getProvider']>>;

type SessionInternals = {
  _queueSteer(text: string, images?: QueueImages): Promise<void>;
  _queueFollowUp(text: string, images?: QueueImages): Promise<void>;
  _isEmittingAgentSettled: boolean;
  _emitQueueUpdate(): void;
  _steeringMessages: string[];
  _followUpMessages: string[];
  _startRun: AsyncMethod;
  _prepareRun: AsyncMethod;
  _runInputHandlers: AsyncMethod;
  _checkCompaction: AsyncMethod;
  _normalizePromptImages: AsyncMethod;
  _runAutoCompaction: AsyncMethod;
  _runDefaultCompaction: AsyncMethod;
  _flushPendingBashMessages(): void;
  _flushPendingCustomMessages(): void;
  _recordSelection(): void;
  _getCallableTools(active?: Set<string>): RunnableTool[];
  _executeNestedToolCall: AsyncMethod;
  _beforeToolCall: AsyncMethod;
};

type AgentInternals = {
  runWithLifecycle: AsyncMethod;
  processEvents(event: AgentEvent): Promise<void>;
  handleRunFailure(error: unknown, aborted: boolean): Promise<void>;
};

type RuntimeInternals = {
  prepareRequest(...args: unknown[]): Promise<{ provider: Provider }>;
};

interface Attempt {
  invocation: PiWorkInvocation;
  method: Method;
  queue?: QueueKind;
  message?: UserMessage;
  open: boolean;
  submitted?: boolean;
  accepted?: boolean;
  appended?: boolean;
}

interface RunEffects {
  owners: Set<Attempt>;
  nestedOwner?: Attempt;
  sawUser: boolean;
  collectingUsers: boolean;
  hasUntrackedUser: boolean;
}

interface SyntheticFailure {
  run: RunEffects;
  message?: Extract<AgentMessage, { role: 'assistant' }>;
}

const newProviderOperations = new Set<PropertyKey>([
  'stream',
  'streamSimple',
  'fetchDeferred',
  'generateImages',
  'classify',
]);

interface Scope {
  attempt: Attempt;
  masked: boolean;
  queueAnnouncement?: { deferred: boolean };
}

function userMessage(input: unknown): input is UserMessage {
  return typeof input === 'object' && input !== null && (input as { role?: unknown }).role === 'user';
}

/** Verify on the same descriptor that is flushed. The path must still name that exact file. */
function verifySavedUser(
  sessionFile: string,
  sessionId: string,
  messageId: string,
  message: UserMessage,
  before: BigIntStats | undefined,
): PiSavedUserEntry | undefined {
  const fd = openSync(sessionFile, 'r+');
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || (before && (before.dev !== opened.dev || before.ino !== opened.ino))) return;
    const saved = readFileSync(fd, 'utf8');
    if (!saved.endsWith('\n')) return;
    const [header, ...entries] = saved
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    if (header?.type !== 'session' || header.id !== sessionId) return;
    const matches = entries.filter((entry) => entry?.id === messageId);
    if (matches.length !== 1 || matches[0].type !== 'message' || !isDeepStrictEqual(matches[0].message, message))
      return;
    fsyncSync(fd);
    if (!before && process.platform !== 'win32') {
      const directory = openSync(dirname(sessionFile), 'r');
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
    const after = fstatSync(fd, { bigint: true });
    const named = statSync(sessionFile, { bigint: true });
    if (
      opened.size !== after.size ||
      opened.mtimeNs !== after.mtimeNs ||
      opened.ctimeNs !== after.ctimeNs ||
      after.dev !== named.dev ||
      after.ino !== named.ino ||
      after.size !== named.size ||
      after.mtimeNs !== named.mtimeNs ||
      after.ctimeNs !== named.ctimeNs
    )
      return;
    return {
      messageId,
      sessionId,
      sessionFile,
      messageDigest: createHash('sha256').update(JSON.stringify(message)).digest('hex'),
      visibleAt: new Date().toISOString(),
    };
  } finally {
    closeSync(fd);
  }
}

/** Pinned SDK seams, scoped to the AgentSession and SessionManager the host opened. */
export class WorkSdkSession {
  private readonly context = new AsyncLocalStorage<Scope>();
  private readonly bindings = new WeakMap<UserMessage, Attempt>();
  private readonly pending = new Set<Attempt>();
  private readonly installed: Array<() => boolean> = [];
  private readonly manager: AgentSession['sessionManager'];
  private readonly agent: AgentSession['agent'];
  private readonly internals: SessionInternals;
  private readonly effects = new AsyncLocalStorage<RunEffects>();
  private readonly syntheticFailure = new AsyncLocalStorage<SyntheticFailure>();
  private readonly requestFence = new AsyncLocalStorage<(() => void) | null>();
  private readonly prompt: AgentSession['prompt'];
  private readonly steer: AgentSession['steer'];
  private readonly followUp: AgentSession['followUp'];
  private readonly emitQueueUpdate: () => void;
  private readonly queueEdits?: WorkSdkQueue;
  private readonly untrackedAnnouncement = new AsyncLocalStorage<{ deferred: boolean }>();
  private retired = false;

  static attach(pi: PiModule, session: AgentSession, threadId: string): WorkSdkSession | undefined {
    const file = session.sessionManager.getSessionFile();
    if (
      Object.getPrototypeOf(session) !== pi.AgentSession.prototype ||
      Object.getPrototypeOf(session.sessionManager) !== pi.SessionManager.prototype ||
      session.sessionManager.getSessionId() !== threadId ||
      !session.sessionManager.isPersisted() ||
      !file
    )
      return;
    const internals = session as unknown as SessionInternals;
    if (
      typeof internals._isEmittingAgentSettled !== 'boolean' ||
      !Array.isArray(internals._steeringMessages) ||
      !Array.isArray(internals._followUpMessages) ||
      !hasMethods(session, [
        'prompt',
        'steer',
        'followUp',
        'sendCustomMessage',
        '_queueSteer',
        '_queueFollowUp',
        '_emitQueueUpdate',
        '_startRun',
        '_prepareRun',
        '_runInputHandlers',
        '_checkCompaction',
        '_normalizePromptImages',
        '_runAutoCompaction',
        '_runDefaultCompaction',
        '_flushPendingBashMessages',
        '_flushPendingCustomMessages',
        '_recordSelection',
        '_getCallableTools',
        '_executeNestedToolCall',
        '_beforeToolCall',
      ]) ||
      !hasMethods(session.agent, [
        'prompt',
        'steer',
        'followUp',
        'runWithLifecycle',
        'processEvents',
        'handleRunFailure',
      ]) ||
      !hasOwnMethod(session.agent, 'streamFunction') ||
      !hasOwnMethod(session.agent, 'prepareRequest') ||
      !hasMethods(session.modelRuntime, ['prepareRequest', 'resolveModel', 'cancelDeferred']) ||
      !hasMethods(session.sessionManager, ['appendMessage', ...guardedWrites])
    )
      return;
    return new WorkSdkSession(session, threadId, resolve(file));
  }

  private constructor(
    private readonly session: AgentSession,
    private readonly threadId: string,
    private readonly file: string,
  ) {
    this.manager = session.sessionManager;
    this.agent = session.agent;
    this.internals = session as unknown as SessionInternals;
    this.prompt = session.prompt.bind(session);
    this.steer = session.steer.bind(session);
    this.followUp = session.followUp.bind(session);
    this.emitQueueUpdate = this.internals._emitQueueUpdate.bind(session);

    const storage = hasMethods(this.agent, ['peekQueuedMessages']) && SdkQueueStorage.attach(session);
    if (storage) {
      this.queueEdits = new WorkSdkQueue(
        storage,
        (message) => {
          const attempt = this.bindings.get(message as UserMessage);
          return (
            attempt && {
              identity: attempt.invocation.queueIdentity,
              accepted: attempt.accepted,
              signal: attempt.invocation.signal,
            }
          );
        },
        (message) => {
          const attempt = this.bindings.get(message as UserMessage);
          if (attempt) this.finish(attempt);
        },
        () => {
          try {
            this.assertLive();
          } catch {
            throw new QueueStaleError();
          }
        },
      );
      const peek = this.agent.peekQueuedMessages.bind(this.agent);
      this.install(this.agent, 'peekQueuedMessages', () => {
        const messages = peek();
        this.queueEdits?.preview(messages);
        return messages;
      });
    }

    this.mask(session, 'prompt');
    this.mask(session, 'steer');
    this.mask(session, 'followUp');
    this.mask(session, 'sendCustomMessage');
    this.install(this.internals, '_emitQueueUpdate', () => {
      const announcement = this.context.getStore()?.queueAnnouncement ?? this.untrackedAnnouncement.getStore();
      if (announcement) announcement.deferred = true;
      else this.emitQueueUpdate();
    });
    this.guardQueue('_queueSteer', 'steer');
    this.guardQueue('_queueFollowUp', 'followUp');
    this.installEffectGuards();

    const prompt = this.agent.prompt.bind(this.agent);
    this.install(this.agent, 'prompt', (input: AgentMessage | AgentMessage[] | string, images?: QueueImages) =>
      this.submit('prompt', input, () => (typeof input === 'string' ? prompt(input, images) : prompt(input))),
    );
    const steer = this.agent.steer.bind(this.agent);
    this.install(this.agent, 'steer', (input) => this.submit('steer', input, () => steer(input)));
    const followUp = this.agent.followUp.bind(this.agent);
    this.install(this.agent, 'followUp', (input) => this.submit('followUp', input, () => followUp(input)));

    const append = this.manager.appendMessage.bind(this.manager);
    this.install(this.manager, 'appendMessage', (message) => this.append(message, append));
  }

  private installEffectGuards(): void {
    // The pinned preparation path has separate awaits for input, auth, compaction,
    // before_agent_start and image normalization. Fence both sides of these seams.
    this.guardAwait('_runInputHandlers');
    this.guardAwait('_checkCompaction');
    this.guardAwait('_normalizePromptImages');
    this.guardAwait('_prepareRun');
    const startRun = this.internals._startRun.bind(this.session);
    this.install(this.internals, '_startRun', (...args) => {
      this.assertEffects();
      return this.withRun(() => startRun(...args));
    });
    for (const key of ['_runAutoCompaction', '_runDefaultCompaction'] as const) {
      const run = this.internals[key].bind(this.session);
      this.install(this.internals, key, (...args) => {
        this.assertEffects();
        return run(...args);
      });
    }
    for (const key of ['_flushPendingBashMessages', '_flushPendingCustomMessages', '_recordSelection'] as const) {
      const flush = this.internals[key].bind(this.session);
      this.install(this.internals, key, () => {
        try {
          this.assertEffects();
        } catch {
          // Pi also flushes on failure, and records selection before its run's finally.
          // Skip denied writes and let the guarded core submission or cleanup settle.
          return;
        }
        flush();
      });
    }
    for (const key of guardedWrites) this.guardWrite(key);

    const agent = this.agent as unknown as AgentInternals;
    const runWithLifecycle = agent.runWithLifecycle.bind(this.agent);
    this.install(agent, 'runWithLifecycle', (...args) =>
      this.effects.getStore() ? runWithLifecycle(...args) : this.withRun(() => runWithLifecycle(...args)),
    );
    const handleRunFailure = agent.handleRunFailure.bind(this.agent);
    this.install(agent, 'handleRunFailure', (error, aborted) => {
      const run = this.effects.getStore();
      return run
        ? this.syntheticFailure.run({ run }, () => handleRunFailure(error, aborted))
        : handleRunFailure(error, aborted);
    });
    const processEvents = agent.processEvents.bind(this.agent);
    this.install(agent, 'processEvents', (event) => {
      if (event.type === 'message_start' || event.type === 'message_end')
        this.queueEdits?.assertNotExcluded(event.message);
      const run = this.effects.getStore();
      if (event.type === 'tool_execution_start') this.assertEffects();
      if (run && (event.type === 'message_start' || event.type === 'message_end')) {
        if (event.type === 'message_start' && userMessage(event.message)) {
          if (!run.collectingUsers) {
            run.owners.clear();
            run.hasUntrackedUser = false;
          }
          run.sawUser = run.collectingUsers = true;
          const attempt = this.bindings.get(event.message);
          if (attempt) run.owners.add(attempt);
          else run.hasUntrackedUser = true;
        } else if (event.message.role === 'assistant') {
          if (event.type === 'message_start') run.collectingUsers = false;
          const failure = this.syntheticFailure.getStore();
          // The pinned failure handler immediately emits one start/end pair with
          // the same new message object before any of its settlement callbacks.
          if (failure?.run === run && !failure.message && event.type === 'message_start')
            failure.message = event.message;
          try {
            this.assertEffects();
          } catch (error) {
            if (failure?.run === run && failure.message === event.message) return Promise.resolve();
            // A real response is consumed by the core even if its events are hidden.
            // Reject progression so it cannot reach tool preparation or execution.
            throw error;
          }
        }
      }
      return processEvents(event);
    });

    this.installToolGuards();

    const stream = this.agent.streamFunction.bind(this.agent);
    this.install(this.agent, 'streamFunction', (model, context, options) => {
      const owners = this.effectOwners();
      const fence = this.fence(owners);
      if (!fence) return stream(model, context, options);
      fence();
      return this.requestFence.run(fence, () => {
        // A batch can contain other accepted users. Never tie that shared request to one work signal.
        if (owners.length !== 1 || this.effects.getStore()?.hasUntrackedUser) return stream(model, context, options);
        const owner = owners[0].invocation.signal;
        const signal = options?.signal ? AbortSignal.any([options.signal, owner]) : owner;
        return stream(model, context, { ...options, signal });
      });
    });
    const runtime = this.session.modelRuntime as unknown as RuntimeInternals;
    const prepareRequest = runtime.prepareRequest.bind(runtime);
    this.install(runtime, 'prepareRequest', (...args) => {
      const fence = this.currentRequestFence();
      if (!fence) return prepareRequest(...args);
      fence();
      // ModelRuntime awaits auth and headers before calling the provider in its lazy stream.
      // Check on that actual call stack, using the owner captured at the request boundary.
      return prepareRequest(...args).then((prepared) => {
        const { provider } = prepared;
        return {
          ...prepared,
          provider: new Proxy(Object.create(provider) as Provider, {
            get(_target, key) {
              const operation = Reflect.get(provider, key);
              if (!newProviderOperations.has(key) || typeof operation !== 'function') return operation;
              return (...args: unknown[]) => {
                fence();
                return Reflect.apply(operation, provider, args);
              };
            },
          }),
        };
      });
    });
    const modelRuntime = this.session.modelRuntime;
    const resolveModel = modelRuntime.resolveModel.bind(modelRuntime);
    this.install(modelRuntime, 'resolveModel', (...args) => {
      const fence = this.currentRequestFence();
      if (!fence) return resolveModel(...args);
      fence();
      return resolveModel(...args).then((resolved) => {
        fence();
        return resolved;
      });
    });
    // Deferred cancellation is cleanup for an already-started request.
    const cancelDeferred = modelRuntime.cancelDeferred.bind(modelRuntime);
    this.install(modelRuntime, 'cancelDeferred', (...args) =>
      this.requestFence.run(null, () => cancelDeferred(...args)),
    );
  }

  private installToolGuards(): void {
    // Nested starts bypass core events. Policy can begin after the nested
    // runner has awaited its listeners or serial queue, so check again there.
    for (const key of ['_executeNestedToolCall', '_beforeToolCall'] as const) {
      const call = this.internals[key].bind(this.session);
      this.install(this.internals, key, (...args) => {
        try {
          this.assertEffects();
        } catch (error) {
          return Promise.reject(error);
        }
        return call(...args);
      });
    }

    const prepare = this.agent.prepareRequest as NonNullable<typeof this.agent.prepareRequest>;
    this.install(this.agent, 'prepareRequest', (request, signal) => {
      const fence = this.currentRequestFence();
      const prepared = prepare.call(this.agent, request, signal);
      if (!fence) return prepared;
      return Promise.resolve(prepared).then<AgentRequestUpdate | undefined>((update) => {
        const context = update?.context ?? request.context;
        if (!context.tools?.length) return update ? update : undefined;
        return { ...update, context: { ...context, tools: context.tools.map((tool) => this.guardTool(tool, fence)) } };
      });
    });
    const getCallableTools = this.internals._getCallableTools.bind(this.session);
    this.install(this.internals, '_getCallableTools', (active) => {
      const tools = getCallableTools(active);
      // Nested SDK calls read this list again before the same core execute door.
      // The parent execute scope carries the owner even across nested policy awaits.
      return this.currentRequestFence() ? tools.map((tool) => this.guardTool(tool)) : tools;
    });
  }

  private guardTool(tool: RunnableTool, fence?: () => void): RunnableTool {
    const prepare = tool.prepareArguments;
    return {
      ...tool,
      ...(prepare && {
        prepareArguments: (args) => {
          (fence ?? this.currentRequestFence())?.();
          return prepare.call(tool, args);
        },
      }),
      execute: (...args) => {
        const owner = fence ?? this.currentRequestFence();
        if (!owner) return tool.execute(...args);
        owner();
        return this.requestFence.run(owner, () => tool.execute(...args));
      },
    };
  }

  private currentRequestFence(): (() => void) | null | undefined {
    const fence = this.requestFence.getStore();
    return fence === undefined ? this.fence(this.effectOwners()) : fence;
  }

  private withRun<T>(call: () => T): T {
    const scope = this.context.getStore();
    return this.effects.run(
      {
        owners: new Set(),
        nestedOwner: scope?.masked ? scope.attempt : undefined,
        sawUser: false,
        collectingUsers: false,
        hasUntrackedUser: false,
      },
      call,
    );
  }

  private guardAwait(key: '_runInputHandlers' | '_checkCompaction' | '_normalizePromptImages' | '_prepareRun'): void {
    const run = this.internals[key].bind(this.session);
    this.install(this.internals, key, (...args) => {
      const fence = this.currentRequestFence();
      if (!fence) return run(...args);
      fence();
      return run(...args).then((result) => {
        fence();
        return result;
      });
    });
  }

  private guardWrite<K extends keyof EffectManager>(key: K): void {
    const write = this.manager[key] as (...args: unknown[]) => unknown;
    this.install(this.manager, key, ((...args: unknown[]) => {
      this.assertEffects();
      return write.apply(this.manager, args);
    }) as EffectManager[K]);
  }

  private effectOwners(): Attempt[] {
    const run = this.effects.getStore();
    if (run?.sawUser) return run.owners.size ? [...run.owners] : run.nestedOwner ? [run.nestedOwner] : [];
    const attempt = this.context.getStore()?.attempt;
    return attempt ? [attempt] : [];
  }

  private fence(owners: Attempt[]): (() => void) | undefined {
    if (!owners.length) return;
    const scope = this.context.getStore();
    const nested = this.effects.getStore()?.nestedOwner ?? (scope?.masked ? scope.attempt : undefined);
    return () => {
      this.assertLive();
      for (const attempt of owners) {
        attempt.invocation.signal.throwIfAborted();
        if (attempt.submitted || attempt === nested) attempt.invocation.assertBoundOwner(attempt.appended === true);
        else attempt.invocation.assertSdkCurrent();
      }
    };
  }

  private assertEffects(): void {
    this.currentRequestFence()?.();
  }

  /** Includes a dequeued object awaiting append. Queue text and emptiness cannot establish exclusion. */
  hasTrackedQueue(): boolean {
    return [...this.pending].some((attempt) => attempt.queue !== undefined);
  }

  queueMetadata() {
    return this.queueEdits?.metadata();
  }

  queueInputs() {
    return this.queueEdits?.inputs();
  }

  editQueue(change: PiQueueChange, editor: PiQueueEditor): boolean {
    if (!this.queueEdits) throw new QueueStaleError();
    return this.queueEdits.edit(change, editor);
  }

  announceQueueEdit(): void {
    try {
      this.emitQueueUpdate();
    } catch {
      // The durable operation has committed. A failed observer can read the current queue again.
    }
  }

  retire(): void {
    this.retired = true;
    // A bound object can already be inside the SDK's message_end await. Keep the weak
    // association long enough to stop its late continuation at append after disposal.
    this.pending.clear();
  }

  callPrompt(
    text: string,
    options: PromptOptions,
    invocation: PiWorkInvocation,
    recordMetadata?: () => void,
  ): Promise<void> {
    return this.invoke(
      'prompt',
      options.streamingBehavior,
      invocation,
      () =>
        this.prompt(text, {
          ...options,
          preflightResult: (result) => {
            if (result === 'handled') {
              this.assertEffects();
              invocation.handled();
            }
          },
        }),
      recordMetadata,
    );
  }

  callQueue(
    kind: QueueKind,
    text: string,
    images: QueueImages,
    invocation: PiWorkInvocation,
    recordMetadata?: () => void,
  ) {
    return this.invoke(
      kind,
      kind,
      invocation,
      async () => {
        const result = await this[kind](text, images);
        if (result === 'handled') {
          this.assertEffects();
          invocation.handled();
        }
        return result;
      },
      recordMetadata,
    );
  }

  private invoke<T>(
    method: Method,
    queue: QueueKind | undefined,
    invocation: PiWorkInvocation,
    call: () => Promise<T>,
    recordMetadata?: () => void,
  ): Promise<T> {
    this.assertLive();
    if (method === 'prompt' && this.internals._isEmittingAgentSettled)
      throw new Error('The SDK would defer this delivery.');
    const attempt: Attempt = { invocation, method, queue, open: true };
    this.pending.add(attempt);
    return this.effects.exit(() =>
      this.requestFence.exit(() =>
        this.context.run({ attempt, masked: false }, () => {
          try {
            invocation.enterSdk();
            if (recordMetadata) {
              recordMetadata();
              this.assertLive();
              invocation.assertSdkCurrent();
            }
            return call().finally(() => {
              // Idle prompt completion covers its whole run. A queued object can outlive this invocation.
              if (!attempt.message || attempt.queue === undefined) this.finish(attempt);
            });
          } catch (error) {
            this.finish(attempt);
            throw error;
          }
        }),
      ),
    );
  }

  /** Extension-originated nested SDK sends inherit cancellation, but cannot inherit receipt identity. */
  private mask<K extends 'prompt' | 'steer' | 'followUp' | 'sendCustomMessage'>(target: AgentSession, key: K): void {
    const original = target[key] as (...args: unknown[]) => Promise<unknown>;
    this.install(target, key, ((...args: unknown[]) => {
      if (this.retired) return Promise.reject(new Error('The SDK delivery session is closed.'));
      const scope = this.context.getStore();
      const call = () => {
        this.assertEffects();
        return original.apply(target, args);
      };
      return scope ? this.context.run({ attempt: scope.attempt, masked: true }, call) : call();
    }) as AgentSession[K]);
  }

  /** The private queue methods are synchronous through core enqueue, despite their Promise signature. */
  private guardQueue(key: '_queueSteer' | '_queueFollowUp', kind: QueueKind): void {
    const original = this.internals[key].bind(this.session);
    this.install(this.internals, key, (text, images) => {
      if (this.retired) return Promise.reject(new Error('The SDK delivery session is closed.'));
      const scope = this.context.getStore();
      if (!scope || scope.masked) {
        this.assertEffects();
        if (!this.queueEdits) return original(text, images);
        const announcement = { deferred: false };
        const result = this.untrackedAnnouncement.run(announcement, () => original(text, images));
        if (announcement.deferred) this.emitQueueUpdate();
        return result;
      }
      this.assertLive();
      scope.attempt.invocation.signal.throwIfAborted();
      if (scope.attempt.queue !== kind) throw new Error('The SDK changed the delivery route.');
      // Materialize extension-supplied arrays before any mirror mutation. The pinned
      // queue body then has no observer or await between its one push and core enqueue.
      const copiedImages = images && [...images];
      scope.attempt.invocation.assertSdkCurrent();
      const queueKey = kind === 'steer' ? '_steeringMessages' : '_followUpMessages';
      const display = this.internals[queueKey];
      const length = display.length;
      const announcement = { deferred: false };
      scope.queueAnnouncement = announcement;
      let result: Promise<void>;
      try {
        result = original(text, copiedImages);
      } finally {
        scope.queueAnnouncement = undefined;
      }
      if (announcement.deferred) {
        if (scope.attempt.message) this.emitQueueUpdate();
        else if (this.internals[queueKey] === display && display.length === length + 1) display.length = length;
      }
      return result;
    });
  }

  private submit<T>(method: Method, input: unknown, call: () => T): T {
    if (this.retired) throw new Error('The SDK delivery session is closed.');
    const scope = this.context.getStore();
    if (!scope || scope.masked) {
      this.assertEffects();
      return call();
    }
    const { attempt } = scope;
    this.assertLive();
    attempt.invocation.signal.throwIfAborted();
    attempt.invocation.assertSdkCurrent();
    if (!attempt.open || attempt.message || (method !== attempt.method && method !== attempt.queue))
      throw new Error('The SDK changed the delivery handoff.');
    const users = (Array.isArray(input) ? input : [input]).filter(userMessage);
    if (users.length !== 1) throw new Error('The SDK did not hand off one identifiable user message.');
    attempt.message = users[0];
    attempt.queue = method === 'prompt' ? undefined : method;
    attempt.submitted = true;
    this.bindings.set(users[0], attempt);
    let result: T;
    try {
      result = call();
    } catch (error) {
      this.finish(attempt);
      throw error;
    }
    if (method === 'prompt') attempt.invocation.submitted();
    else {
      attempt.invocation.accepted();
      attempt.accepted = true;
    }
    return result;
  }

  private append(message: SavedMessage, write: (message: SavedMessage) => string): string {
    this.queueEdits?.assertNotExcluded(message);
    const attempt = this.bindings.get(message as UserMessage);
    if (!attempt) {
      this.assertEffects();
      return write(message);
    }
    try {
      this.assertLive();
      attempt.invocation.signal.throwIfAborted();
      attempt.invocation.assertBoundOwner(false);
    } catch (error) {
      this.finish(attempt);
      throw error;
    }
    let before: BigIntStats | undefined;
    let canVerify = true;
    try {
      before = statSync(this.file, { bigint: true, throwIfNoEntry: false });
    } catch {
      canVerify = false;
    }
    let messageId: string;
    try {
      messageId = write(message);
      attempt.appended = true;
    } catch (error) {
      this.finish(attempt);
      throw error;
    }
    try {
      if (!canVerify) return messageId;
      this.assertLive();
      attempt.invocation.signal.throwIfAborted();
      const entry = this.manager.getEntry(messageId);
      if (entry?.type !== 'message' || entry.message !== message || !userMessage(message)) return messageId;
      const proof = verifySavedUser(this.file, this.threadId, messageId, message, before);
      if (proof) attempt.invocation.appended(proof);
    } catch {
      // Pi's append already returned successfully. A failed proof must never break the transcript or resend.
    } finally {
      this.finish(attempt);
    }
    return messageId;
  }

  private finish(attempt: Attempt): void {
    if (attempt.message) this.bindings.delete(attempt.message);
    attempt.message = undefined;
    attempt.open = false;
    this.pending.delete(attempt);
  }

  private assertLive(): void {
    const file = this.manager.getSessionFile();
    if (
      this.retired ||
      this.session.agent !== this.agent ||
      this.session.sessionManager !== this.manager ||
      this.manager.getSessionId() !== this.threadId ||
      !file ||
      resolve(file) !== this.file ||
      !this.installed.every((isCurrent) => isCurrent())
    )
      throw new Error('The SDK delivery session is no longer current.');
  }

  private install<T, K extends keyof T>(target: T, key: K, method: T[K]): void {
    target[key] = method;
    this.installed.push(() => target[key] === method);
  }
}

function hasMethods(target: object, methods: readonly string[]): boolean {
  if (!Object.isExtensible(target)) return false;
  const prototype = Object.getPrototypeOf(target);
  return methods.every((name) => {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    return !Object.hasOwn(target, name) && descriptor?.writable && typeof descriptor.value === 'function';
  });
}

function hasOwnMethod(target: object, name: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  return !!descriptor?.writable && typeof descriptor.value === 'function';
}
