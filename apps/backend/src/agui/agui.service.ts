import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AbstractAgent } from '@ag-ui/client';
import { type BaseEvent, EventType, type RunAgentInput } from '@ag-ui/core';
import { CopilotRuntime, createCopilotRuntimeHandler } from '@copilotkit/runtime/v2';
import { isAborted, isInterrupt } from '@pi-kit/pi-adapter';
import { type ComposerChip, threadRefKey, type WorkDeliveryRun, type WorkIntakeEnvelope } from '@pi-kit/protocol';
import { type Observable, Subject } from 'rxjs';
import { CONFIG } from '../app/config.token';
import type { BackendConfig } from '../app/config';
import { ChangesRepository } from '../db/changes.repository';
import { VoiceWorkEventsRepository } from '../db/voice-work-events.repository';
import { McpService } from '../mcp/mcp.service';
import { BgAgent } from '../bg-agents/bg-agent-runner';
import { PiSessionService } from '../pi/pi-session.service';
import { ThreadsService } from '../threads/threads.service';
import { PiAgent } from './pi-agent';
import { PiAgentRunner } from './pi-agent-runner';
import { copyRunMiddleware } from './run-with-middleware';
import {
  isTrackedWorkQuestion,
  type TrackedWorkAnswer,
  type TrackedWorkResult,
  type TrackedWorkRunRef,
  TrackedWorkResultObserver,
} from './tracked-work-result';
import type { WorkRuntimeRun } from './work-delivery.service';

/** How a run that no browser started ended (`AguiService.runHeadless`). `interrupted`: pi stopped to ask the person a question nobody is there to answer. */
export interface HeadlessRun {
  status: 'finished' | 'aborted' | 'error' | 'interrupted';
  error?: string;
}

/** `(Request) => Response` handler of CopilotKit's runtime with pi registered as agent `pi`. */
@Injectable()
export class AguiService {
  private readonly logger = new Logger(AguiService.name);
  /** Path the renderer's `runtimeUrl` points at; the Nest global prefix is `api`. */
  static readonly BASE_PATH = '/api/copilotkit';

  readonly handle: (request: Request) => Promise<Response>;
  private readonly trackedWorkResults = new Subject<TrackedWorkResult>();
  readonly trackedWorkResults$ = this.trackedWorkResults.asObservable();
  private readonly trackedQuestions = new Map<
    string,
    { requestId: string; runId: string; targetKey: string; interruptIds: Set<string> }
  >();
  private readonly agent: PiAgent;
  private readonly observers = new Map<
    string,
    {
      runId: string;
      agent: AbstractAgent;
      events: Subject<BaseEvent>;
      presentation?: WorkDeliveryRun['presentation'];
    }
  >();

  constructor(
    private readonly sessions: PiSessionService,
    threads: ThreadsService,
    private readonly runner: PiAgentRunner,
    mcp: McpService,
    changes: ChangesRepository,
    @Inject(CONFIG) config: BackendConfig,
    private readonly workEvents: VoiceWorkEventsRepository,
  ) {
    this.agent = new PiAgent(sessions, {
      defaultCwd: config.defaultCwd,
      threads,
      carry: new Map(),
      relayMcp: (threadId, request, signal) => mcp.relay(threadId, request, signal),
      reviewRecorded: (threadId) => changes.clearComments(threadId),
      beforePrompt: (threadId) => runner.beforePrompt(threadId),
    });
    // Turns pi starts by itself run through the same agent, so they stream and replay like any other.
    runner.useAgent(() => this.agent.clone());
    const runtime = new CopilotRuntime({
      // `pi-bg` is a background agent's transcript; the runner hands its requests to `BgAgentRunner`.
      agents: { pi: this.agent, 'pi-bg': new BgAgent() },
      // Durable threads: runs, replay and stop go through our runner, not the in-memory one.
      runner,
      // A2UI: advertised to the browser so it mounts the A2UI renderer, and the middleware turns a click on
      // a surface into the message pair PiAgent prompts with. pi owns its render_a2ui tool and bundled skill;
      // frontend-injected tools are not forwarded to pi. Surfaces come from tool results (`a2ui_operations`).
      a2ui: { agents: ['pi'], injectA2UITool: false },
      // pi registers generateSandboxedUi itself; CopilotKit transforms its argument stream into UI activities.
      openGenerativeUI: { agents: ['pi'] },
    });
    // No `cors` option: Nest's CORS middleware (origin list from PI_KIT_ORIGIN) answers first, and a
    // second layer would add duplicate headers. Auth is the global bearer guard.
    this.handle = createCopilotRuntimeHandler({ runtime, basePath: AguiService.BASE_PATH });
  }

  async openTrackedRun(
    request: WorkDeliveryRun,
    signal: AbortSignal,
    accept: (agent: AbstractAgent) => Observable<BaseEvent>,
  ): Promise<Response> {
    let began = false;
    let denied: unknown;
    const response = await this.runner.withTrackedIngress(
      {
        threadId: request.intake.threadRef.threadId,
        runId: request.runId,
        accept: (agent) => {
          if (began) throw new Error('Tracked run already admitted.');
          began = true;
          try {
            return this.runner.withoutTrackedIngress(() => accept(agent));
          } catch (error) {
            denied = error;
            throw new Error('Tracked work was not admitted.', { cause: error });
          }
        },
      },
      () =>
        this.handle(
          new Request('http://127.0.0.1' + AguiService.BASE_PATH + '/agent/pi/run', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
            body: JSON.stringify(this.trackedInput(request.intake, request.runId, request.presentation)),
            signal,
          }),
        ),
    );
    if (denied !== undefined || !began || !response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw denied ?? new Error('Tracked work stream could not start.');
    }
    return response;
  }

  observeTrackedRun(
    requestId: string,
    runId: string,
    agent: AbstractAgent,
    events: Subject<BaseEvent>,
    signal: AbortSignal,
    presentation?: WorkDeliveryRun['presentation'],
  ): void {
    const observer = { runId, agent, events, presentation };
    this.observers.set(requestId, observer);
    const forget = () => {
      if (this.observers.get(requestId) === observer) this.observers.delete(requestId);
    };
    signal.addEventListener('abort', forget, { once: true });
    events.subscribe({ complete: forget, error: forget }).add(() => signal.removeEventListener('abort', forget));
    if (signal.aborted) forget();
  }

  private trackedInput(
    intake: WorkIntakeEnvelope,
    runId: string,
    presentation?: WorkDeliveryRun['presentation'],
  ): RunAgentInput {
    return {
      threadId: intake.threadRef.threadId,
      runId,
      state: {},
      messages: [
        {
          id: intake.requestId,
          role: 'user',
          content: [
            { type: 'text', text: intake.text },
            ...intake.images.map(({ data, mimeType }) => ({
              type: 'image' as const,
              source: { type: 'data' as const, value: data, mimeType },
            })),
          ],
        },
      ],
      tools: [],
      context: [],
      forwardedProps: {
        fileRefs: intake.fileRefs,
        skills: intake.chips,
        review: intake.review,
        streamingBehavior: intake.options.delivery,
        ...(presentation ? { a2uiCatalogAvailable: presentation.a2uiCatalogAvailable } : {}),
      },
    };
  }

  /** Start one durable intake through the same runner and agent as the composer. */
  async runTrackedWork(work: WorkRuntimeRun): Promise<void> {
    const { intake, signal } = work;
    const { threadId } = intake.threadRef;
    const observed = this.observers.get(intake.requestId);
    const input = this.trackedInput(intake, observed?.runId ?? randomUUID(), observed?.presentation);
    let resolveHandoff!: () => void;
    let rejectHandoff!: (error: unknown) => void;
    const handoff = new Promise<void>((resolve, reject) => {
      resolveHandoff = resolve;
      rejectHandoff = reject;
    });
    let began = false;
    let entered = false;
    let submitted = false;
    let resultObserver: TrackedWorkResultObserver | undefined;
    const abort = () => {
      // Preparation must exit before proving noninvocation. After entry, pi owns its work
      // and the retired/aborted SDK gate excludes further tracked submission and proof.
      if (entered) rejectHandoff(signal.reason);
    };
    const agent = this.agent.cloneForWork({
      ...work,
      began: () => {
        began = true;
      },
      ended: (error) => (error === undefined ? resolveHandoff() : rejectHandoff(error)),
      claim: (artifact) => {
        const invocation = work.claim(artifact);
        if (!invocation) return;
        return {
          ...invocation,
          enterSdk: () => {
            invocation.enterSdk();
            entered = true;
          },
          submitted: () => {
            invocation.submitted();
            submitted = true;
            resolveHandoff();
          },
          accepted: () => {
            invocation.accepted();
            resolveHandoff();
          },
          handled: () => {
            invocation.handled();
            resolveHandoff();
          },
        };
      },
    });
    agent.observeSessionEvents((event) => resultObserver?.noteSessionEvent(event));
    if (observed) copyRunMiddleware(observed.agent, agent);
    signal.addEventListener('abort', abort, { once: true });
    try {
      this.runner
        .runTracked({ threadId, agent, input }, signal, () => {
          resultObserver = new TrackedWorkResultObserver(
            { requestId: intake.requestId, threadRef: intake.threadRef, runId: input.runId },
            1,
          );
        })
        .subscribe({
          next: (event) => {
            resultObserver?.note(event);
            observed?.events.next(event);
          },
          error: (error: unknown) => {
            observed?.events.error(error);
            if (!began) rejectHandoff(error);
          },
          complete: () => {
            observed?.events.complete();
            if (!began) resolveHandoff();
            // Even after the runner admits a run, a race at the SDK can turn its input into a queue entry.
            const result =
              !entered || submitted
                ? resultObserver?.result(submitted, () => this.sessions.pendingDialogs(threadId))
                : undefined;
            if (result) this.publishTrackedWorkResult(result);
          },
        });
      await handoff;
    } catch (error) {
      observed?.events.error(error);
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  private publishTrackedWorkResult(result: TrackedWorkResult): void {
    try {
      this.workEvents.append(result);
    } catch {
      this.logger.error('Unable to retain a tracked work outcome.');
      return;
    }
    for (const [threadId, pending] of this.trackedQuestions) {
      if (!this.sessions.pendingDialogs(threadId).some(({ id }) => pending.interruptIds.has(id))) {
        this.trackedQuestions.delete(threadId);
      }
    }
    if (result.status === 'inputNeeded') {
      this.trackedQuestions.set(result.threadRef.threadId, {
        requestId: result.requestId,
        runId: result.runId,
        targetKey: threadRefKey(result.threadRef),
        interruptIds: new Set(result.questions.map(({ interruptId }) => interruptId)),
      });
    }
    this.trackedWorkResults.next(result);
  }

  /** Read-only liveness check. The host separately checks the caller and original assignment. */
  isTrackedWorkQuestionPending(ref: TrackedWorkRunRef, interruptId: string): boolean {
    const binding = this.trackedQuestions.get(ref.threadRef.threadId);
    return (
      binding?.requestId === ref.requestId &&
      binding.runId === ref.runId &&
      binding.targetKey === threadRefKey(ref.threadRef) &&
      binding.interruptIds.has(interruptId) &&
      isTrackedWorkQuestion(
        this.sessions.pendingDialogs(ref.threadRef.threadId).find(({ id }) => id === interruptId)?.request,
      )
    );
  }

  /** The authenticated caller must recheck the originating lease and assignment through dialog settlement. */
  async resumeTrackedWork(answer: TrackedWorkAnswer, signal: AbortSignal, assertAccess: () => void): Promise<boolean> {
    const { requestId, interruptId, value } = answer;
    const threadRef = { ...answer.threadRef };
    const { threadId } = threadRef;
    const isCurrent = () => {
      const pending = this.sessions.pendingDialogs(threadId).find(({ id }) => id === interruptId)?.request;
      return (
        this.isTrackedWorkQuestionPending(answer, interruptId) &&
        isTrackedWorkQuestion(pending) &&
        typeof value === 'string' &&
        value.length <= 2000 &&
        (pending.method === 'input' || (pending.method === 'select' && pending.options?.includes(value)))
      );
    };
    signal.throwIfAborted();
    assertAccess();
    if (!isCurrent()) return false;

    const runId = randomUUID();
    const input: RunAgentInput = {
      threadId,
      runId,
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
      resume: [{ interruptId, status: 'resolved', payload: { value } }],
    };
    let admitted = false;
    let answered = false;
    let attempted = false;
    let finish!: (settled: boolean) => void;
    const settlement = new Promise<boolean>((resolve) => (finish = resolve));
    const abort = () => queueMicrotask(() => finish(answered));
    signal.addEventListener('abort', abort, { once: true });
    try {
      const response = await this.runner.withTrackedIngress(
        {
          threadId,
          runId,
          accept: (agent) =>
            this.runner.withoutTrackedIngress(() => {
              signal.throwIfAborted();
              assertAccess();
              if (admitted || !isCurrent()) throw new Error('The work question is no longer pending.');
              if (!(agent instanceof PiAgent)) throw new Error('Unexpected work runner agent.');
              const observer = new TrackedWorkResultObserver({ requestId, threadRef, runId }, 0);
              agent.observeSessionEvents((event) => observer.noteSessionEvent(event));
              agent.guardResume((actualThreadId, actualRunId, id, dialogAnswer) => {
                if (attempted) return false;
                attempted = true;
                try {
                  signal.throwIfAborted();
                  assertAccess();
                  if (
                    actualThreadId === threadId &&
                    actualRunId === runId &&
                    id === interruptId &&
                    dialogAnswer.status === 'resolved' &&
                    dialogAnswer.value === value &&
                    isCurrent()
                  ) {
                    answered = this.sessions.answerDialog(threadId, interruptId, dialogAnswer);
                  }
                } catch {
                  return false;
                }
                // Refusals settle when the runner closes so another client can retry after it releases the thread.
                if (answered) finish(true);
                return answered;
              });
              const events = this.runner.run({ threadId, agent, input });
              admitted = true;
              events.subscribe({
                next: (event) => observer.note(event),
                error: () => finish(answered),
                complete: () => {
                  finish(answered);
                  if (!answered) return;
                  const pending = this.sessions.pendingDialogs(threadId);
                  const result = observer.result(true, () => pending);
                  if (result) this.publishTrackedWorkResult(result);
                },
              });
              return events;
            }),
        },
        () =>
          this.handle(
            new Request('http://127.0.0.1' + AguiService.BASE_PATH + '/agent/pi/run', {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
              body: JSON.stringify(input),
              signal,
            }),
          ),
      );
      void response.body?.cancel().catch(() => undefined);
      return admitted && response.ok ? await settlement : answered;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  /**
   * A run of the thread that no browser started (a verification replays a skill in a scratch worktree). It takes the same road as a run from the composer
   * (the runner's lock and log, the status stream, the skill chips), so the thread is a normal thread while it works: visible and stoppable. Resolves when the run is over.
   */
  runHeadless(
    threadId: string,
    text: string,
    options: {
      cwd: string;
      chips?: readonly ComposerChip[];
      images?: readonly { mimeType: string; data: string }[];
      observe?: (event: BaseEvent) => void;
    },
  ): Promise<HeadlessRun> {
    const runId = `headless-${randomUUID()}`;
    const input: RunAgentInput = {
      threadId,
      runId,
      state: {},
      messages: [
        {
          id: randomUUID(),
          role: 'user',
          content: options.images?.length
            ? [
                { type: 'text', text },
                ...options.images.map((image) => ({
                  type: 'image' as const,
                  source: { type: 'data' as const, value: image.data, mimeType: image.mimeType },
                })),
              ]
            : text,
        },
      ],
      tools: [],
      context: [],
      forwardedProps: {
        cwd: options.cwd,
        ...(options.chips && options.chips.length > 0 ? { skills: options.chips } : {}),
      },
    };
    return this.execute(threadId, input, options.observe);
  }

  resumeHeadless(
    threadId: string,
    answers: readonly { interruptId: string; status: 'resolved' | 'cancelled'; payload?: unknown }[],
    options: { cwd: string; observe?: (event: BaseEvent) => void },
  ): Promise<HeadlessRun> {
    return this.execute(
      threadId,
      {
        threadId,
        runId: `headless-${randomUUID()}`,
        state: {},
        messages: [],
        tools: [],
        context: [],
        forwardedProps: { cwd: options.cwd },
        resume: [...answers],
      } as RunAgentInput,
      options.observe,
    );
  }

  private execute(threadId: string, input: RunAgentInput, observe?: (event: BaseEvent) => void): Promise<HeadlessRun> {
    return new Promise<HeadlessRun>((resolve) => {
      let result: HeadlessRun = { status: 'error', error: 'The run ended without a result.' };
      const note = (event: BaseEvent): void => {
        if (event.type === EventType.RUN_ERROR) {
          result = isAborted(event)
            ? { status: 'aborted' }
            : { status: 'error', error: String((event as { message?: unknown }).message ?? 'The run failed.') };
        } else if (event.type === EventType.RUN_FINISHED) {
          result = isInterrupt(event)
            ? { status: 'interrupted' }
            : isAborted(event)
              ? { status: 'aborted' }
              : { status: 'finished' };
        }
      };
      try {
        this.runner.run({ threadId, agent: this.agent.clone(), input }).subscribe({
          next: (event) => {
            note(event);
            try {
              observe?.(event);
            } catch {
              return;
            }
          },
          error: (error: unknown) =>
            resolve({ status: 'error', error: error instanceof Error ? error.message : String(error) }),
          complete: () => resolve(result),
        });
      } catch (error) {
        resolve({ status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    });
  }
}
