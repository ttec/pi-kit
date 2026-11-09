import { join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai' with { 'resolution-mode': 'import' };
import type { PiModule } from '../pi/load-pi';
import type { WorkRuntimeRun, WorkDeliveryRuntime } from './work-delivery.service';
import type { PiWorkInvocation } from '../pi/pi-session.service';

type OfflineReply = Pick<AssistantMessage, 'content' | 'stopReason'>;
export type FixtureRuntimeResult = { kind: 'handled' };
type Artifact = NonNullable<WorkRuntimeRun['artifact']>;

interface FixtureStages {
  prepare(intake: WorkRuntimeRun['intake'], signal: AbortSignal): Promise<Artifact>;
  ready(invocation: PiWorkInvocation, signal: AbortSignal): Promise<void>;
  invoke(invocation: PiWorkInvocation, signal: AbortSignal): Promise<FixtureRuntimeResult>;
}

export function workRuntimeFixture(stages: FixtureStages): WorkDeliveryRuntime & FixtureStages {
  return {
    ...stages,
    assertAvailable: () => undefined,
    async run({ intake, artifact, signal, claim }) {
      const invocation = claim(artifact ?? (await stages.prepare(intake, signal)));
      if (!invocation) return;
      await stages.ready(invocation, signal);
      invocation.enterSdk();
      await stages.invoke(invocation, signal);
      invocation.handled();
    },
  };
}

/** The actual SDK runs; only its profile-local model runtime and stream are replaced. */
export async function offlineWorkModel(pi: PiModule, answer: () => Promise<void | OfflineReply>) {
  const agentDir = pi.getAgentDir();
  const runtime = await pi.ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: join(agentDir, 'models.json'),
  });
  runtime.hasConfiguredAuth = () => true;
  runtime.checkAuth = async () => ({ type: 'api_key', source: 'fixture' });
  runtime.streamSimple = (model) => {
    const response = answer().then((reply) => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: 'Offline reply' }],
      provider: model.provider,
      model: model.id,
      api: model.api,
      stopReason: 'stop' as const,
      timestamp: Date.now(),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      ...reply,
    }));
    // The pinned SDK consumes only the async iterator and result in this deterministic fixture.
    return {
      async *[Symbol.asyncIterator]() {
        const message = await response;
        yield { type: 'done', reason: message.stopReason, message };
      },
      result: () => response,
    } as unknown as ReturnType<typeof runtime.streamSimple>;
  };
  return runtime;
}

export function toolReply(...names: string[]): OfflineReply {
  return {
    content: names.map((name, index) => ({ type: 'toolCall', id: `call-${index}`, name, arguments: {} })),
    stopReason: 'toolUse',
  };
}

export function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
