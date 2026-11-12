import { ThreadProtectionTesting } from '../pi/thread-protection.testing';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import { ConflictException, Module } from '@nestjs/common';
import type { BaseEvent } from '@ag-ui/core';
import { defer, from, ReplaySubject, switchMap } from 'rxjs';
import { afterEach, expect, it, vi } from 'vitest';
import {
  WorkDeliveryRunSchema,
  type StableQueueTarget,
  type WorkIntakeEnvelope,
  type WorkRetryBinding,
} from '@pi-kit/protocol';
import type { BackendConfig } from '../app/config';
import type { ChangesRepository } from '../db/changes.repository';
import { DatabaseService } from '../db/database.service';
import { EventLogRepository } from '../db/event-log.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { workDeliveryFixture } from '../db/work-deliveries.fixture';
import { openWorkWitness } from '../db/work-delivery-witness';
import { WorkDeliveryContinuityService } from '../db/work-delivery-continuity.service';
import type { McpService } from '../mcp/mcp.service';
import { loadPi, resetPiResolution, type PiModule } from '../pi/load-pi';
import { PiPluginService } from '../pi/pi-plugin.service';
import { PiSessionService, type PiQueueChange } from '../pi/pi-session.service';
import { TrustService } from '../pi/trust.service';
import type { LiteLlmService } from '../setup/litellm.service';
import type { ThreadsService } from '../threads/threads.service';
import { AguiService } from './agui.service';
import { PiAgent } from './pi-agent';
import { PiAgentRunner } from './pi-agent-runner';
import { RunnerWorkDeliveryRuntime } from './runner-work-delivery.runtime';
import { WorkDeliveryConfirmations } from './work-delivery-confirmations';
import { WorkDeliveryService } from './work-delivery.service';
import { latch, offlineWorkModel, toolReply } from './work-delivery-runtime.fixture';

const offline = vi.hoisted(() => ({
  answer: vi.fn<Parameters<typeof offlineWorkModel>[1]>(),
  runtimes: [] as Awaited<ReturnType<typeof offlineWorkModel>>[],
}));
vi.mock('../pi/load-pi', async (importOriginal) => {
  const loader = await importOriginal<typeof import('../pi/load-pi')>();
  return {
    ...loader,
    loadPi: async () => {
      loader.assertWorkDeliverySdkAvailable();
      return { ...(await import('@earendil-works/pi-coding-agent')), workDeliveryVerified: true };
    },
    loadPiMcp: () => import('@earendil-works/pi-mcp'),
  };
});
vi.mock('../pi/model-runtime', () => ({
  createModelRuntime: async (pi: PiModule) => {
    const runtime = await offlineWorkModel(pi, offline.answer);
    offline.runtimes.push(runtime);
    return runtime;
  },
}));

const cleanup: Array<() => Promise<void>> = [];
@Module({})
class ImportedPiFixtureModule {}

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetPiResolution();
});

async function host(extension = '') {
  const storage = workDeliveryFixture();
  const threadId = randomUUID();
  const agentDir = join(storage.root, 'agent');
  const project = join(storage.root, 'project');
  mkdirSync(project);
  mkdirSync(join(agentDir, 'extensions'), { recursive: true });
  mkdirSync(join(agentDir, 'prompts'));
  writeFileSync(join(agentDir, 'extensions', 'fixture.ts'), extension || 'export default function () {}');
  writeFileSync(join(agentDir, 'prompts', 'fixture.md'), 'ORIGINAL TEMPLATE');
  writeFileSync(join(project, 'fixture.txt'), 'ORIGINAL FILE');
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  vi.stubEnv('PI_KIT_DATA_DIR', storage.dataDir);
  vi.stubEnv('PI_KIT_PI_DIR', resolve('../../node_modules/@earendil-works/pi-coding-agent'));
  vi.stubEnv('PI_OFFLINE', '1');
  vi.stubEnv('COPILOTKIT_TELEMETRY_DISABLED', 'true');
  resetPiResolution();
  const pi = await loadPi();
  expect(pi.workDeliveryVerified).toBe(true);
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: join(agentDir, 'models.json'),
  });
  const model = modelRuntime.getModels().find((item) => item.provider === 'openai');
  expect(model).toBeDefined();
  writeFileSync(
    join(agentDir, 'settings.json'),
    JSON.stringify({
      defaultProvider: model!.provider,
      defaultModel: model!.id,
      cacheWarming: 'off',
      compaction: { enabled: true, keepRecentTokens: 100 },
    }),
  );
  offline.answer.mockReset();
  offline.answer.mockResolvedValue(undefined);
  offline.runtimes.length = 0;
  const threads = new ThreadsRepository(storage.database);
  const draftPath = join(project, 'draft.jsonl');
  threads.insertDraft({ id: threadId, sessionPath: draftPath, cwd: project });
  const log = new EventLogRepository(storage.database);
  const sessions = new PiSessionService(new TrustService(), new PiPluginService(), {
    refreshCatalog: async () => undefined,
  } as unknown as LiteLlmService, ThreadProtectionTesting.bypass());
  const runner = new PiAgentRunner(log, threads, sessions);
  const resolver = {
    prepareRun: vi.fn(async () => ({
      cwd: project,
      sessionPath: threads.get(threadId)!.sessionPath,
      title: undefined,
    })),
    sessionOpened: vi.fn(),
  };
  const retainWorkResult = vi.fn();
  const agui = new AguiService(
    sessions,
    resolver as unknown as ThreadsService,
    runner,
    {} as McpService,
    { clearComments: vi.fn() } as unknown as ChangesRepository,
    { defaultCwd: project } as BackendConfig,
    { append: retainWorkResult } as never,
  );
  let confirmation: WorkRetryBinding | undefined;
  const service = new WorkDeliveryService(storage.repository, new RunnerWorkDeliveryRuntime(agui, sessions), {
    lookup: async () => confirmation && { mode: 'received', binding: confirmation },
  });
  const app = await Test.createTestingModule({
    imports: [
      {
        module: ImportedPiFixtureModule,
        providers: [{ provide: PiSessionService, useValue: sessions }],
      },
    ],
    providers: [
      { provide: DatabaseService, useValue: storage.database },
      { provide: WorkDeliveryContinuityService, useValue: storage.continuity },
      { provide: PiAgentRunner, useValue: runner },
      { provide: WorkDeliveryService, useValue: service },
    ],
  }).compile();
  await app.init();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  cleanup.push(close);
  const intent = (text: string, overrides: Partial<WorkIntakeEnvelope> = {}): WorkIntakeEnvelope => ({
    ...storage.envelope,
    requestId: randomUUID(),
    threadRef: { ...storage.envelope.threadRef, threadId },
    text,
    images: [],
    fileRefs: [],
    chips: [],
    ...overrides,
  });
  const enqueue = (input: WorkIntakeEnvelope) => {
    service.receive(input);
    service.queue(input.requestId, 0);
  };
  const attempt = (input: WorkIntakeEnvelope) =>
    storage.database.db
      .prepare('SELECT attempt_id, state, proof_json FROM work_delivery_attempts WHERE request_id = ?')
      .get(input.requestId) as { attempt_id: string; state: string; proof_json: string | null } | undefined;
  const status = (input: WorkIntakeEnvelope) => {
    const result = service.status(input.requestId, input.threadRef);
    return result.found ? result.delivery.status : undefined;
  };
  const entries = () =>
    readFileSync(sessions.stats(threadId).sessionFile!, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  return {
    storage,
    log,
    sessions,
    runner,
    resolver,
    agui,
    retainWorkResult,
    service,
    threadId,
    project,
    agentDir,
    model: model!,
    close,
    intent,
    enqueue,
    attempt,
    entries,
    status,
    confirm: (value: WorkRetryBinding) => {
      confirmation = value;
    },
  };
}

async function openWithCompactionHistory(f: Awaited<ReturnType<typeof host>>) {
  const pi = await loadPi();
  const manager = pi.SessionManager.create(f.project, join(f.agentDir, 'sessions'), { id: f.threadId });
  manager.appendModelChange(f.model.provider, f.model.id);
  const words = 'Retained offline test history. '.repeat(100);
  for (let turn = 0; turn < 5; turn++) {
    const timestamp = Date.now() - 60_000 + 2 * turn;
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: words }], timestamp });
    const input = turn === 4 ? f.model.contextWindow - 256 : 500;
    manager.appendMessage({
      role: 'assistant',
      api: f.model.api,
      model: f.model.id,
      provider: f.model.provider,
      content: [{ type: 'text', text: words }],
      stopReason: turn === 4 ? 'aborted' : 'stop',
      timestamp: timestamp + 1,
      usage: {
        input,
        output: 16,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: input + 16,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
  }
  const sessionPath = manager.getSessionFile()!;
  const target = { cwd: f.project, sessionPath, title: undefined };
  f.resolver.prepareRun.mockResolvedValue(target);
  await f.sessions.open(f.threadId, target);
  return sessionPath;
}

it('keeps one actual Copilot stream and one SDK invocation for a tracked composer intent', async () => {
  const f = await host();
  const result = vi.fn();
  f.agui.trackedWorkResults$.subscribe(result);
  const body = WorkDeliveryRunSchema.parse({ runId: randomUUID(), intake: f.intent('A tracked test prompt') });
  const { intake } = body;
  const signal = new AbortController().signal;
  let scheduled: Promise<void> | undefined;
  const open = () =>
    f.agui.openTrackedRun(body, signal, (agent) => {
      const admitted = f.service.receiveAndQueue(intake, { actor: 'test-owner', assertAccess: () => true });
      if (admitted.kind === 'observed') throw new ConflictException();
      const events = new ReplaySubject<BaseEvent>(16);
      f.agui.observeTrackedRun(intake.requestId, body.runId, agent, events, signal);
      scheduled = f.service.dispatchQueued(intake);
      return events.asObservable();
    });

  const first = await open();
  expect(first.headers.get('content-type')).toContain('text/event-stream');
  const stream = await first.text();
  await scheduled;
  expect(stream).toContain('RUN_STARTED');
  expect(stream).toContain('RUN_FINISHED');
  expect(stream).toContain(body.runId);
  expect(f.status(intake)).toBe('visible');
  expect(result).toHaveBeenCalledExactlyOnceWith({
    requestId: intake.requestId,
    threadRef: intake.threadRef,
    runId: body.runId,
    status: 'completed',
    summary: 'Offline reply',
  });
  expect(f.retainWorkResult).toHaveBeenCalledExactlyOnceWith(result.mock.calls[0][0]);
  expect(f.retainWorkResult.mock.invocationCallOrder[0]).toBeLessThan(result.mock.invocationCallOrder[0]);
  expect(offline.answer).toHaveBeenCalledTimes(1);

  await expect(open()).rejects.toBeInstanceOf(ConflictException);
  expect(offline.answer).toHaveBeenCalledTimes(1);
  expect(f.entries().filter((entry) => entry.message?.role === 'user')).toHaveLength(1);
}, 45_000);

it('passes one confirmed-absence claim through the pinned offline SDK, then observes first-send replay', async () => {
  const f = await host();
  const input = f.intent('confirmed absent work through the existing SDK');
  const { requestId, threadRef } = input;
  const actor = 'original-actor';
  const assertAccess = (): true => true;
  const binding = {
    requestId,
    threadRef,
    callerId: actor,
    confirmationId: randomUUID(),
    expectedDeliveryRevision: 0,
    previousAttemptId: null,
  };
  await expect(
    f.service.retryConfirmed({ actor, requestId, threadRef, binding }, assertAccess, async () => ({
      mode: { kind: 'absent', original: { intake: input, assertOriginal: assertAccess } },
      deadline: Date.now() + 60_000,
      assertPendingProof: assertAccess,
    })),
  ).resolves.toMatchObject({ kind: 'accepted', delivery: { receipt: 'confirmed' } });
  await vi.waitFor(() => expect(f.status(input)).toBe('visible'));
  const before = f.storage.registerSnapshot();
  expect(f.service.receiveAndQueue(input, { actor, assertAccess })).toMatchObject({
    kind: 'observed',
    delivery: { status: 'visible' },
  });
  expect(f.storage.registerSnapshot()).toEqual(before);
  expect(f.storage.database.db.prepare('SELECT actor, outbox_order FROM work_deliveries').all()).toEqual([
    { actor, outbox_order: 1 },
  ]);
  expect(f.storage.database.db.prepare('SELECT consumed_attempt_id FROM work_delivery_confirmations').all()).toEqual([
    { consumed_attempt_id: f.attempt(input)?.attempt_id },
  ]);
  expect(offline.answer).toHaveBeenCalledTimes(1);
  expect(f.entries().filter((entry) => entry.message?.content?.[0]?.text === input.text)).toHaveLength(1);
});

function queuedTarget(f: Awaited<ReturnType<typeof host>>, index = 0): StableQueueTarget {
  const snapshot = f.sessions.queue(f.threadId).tracked!;
  return {
    threadRef: snapshot.threadRef,
    expectedRevision: snapshot.revision,
    queueEntryId: snapshot.entries[index].queueEntryId,
  };
}

async function holdOfflineReply(f: Awaited<ReturnType<typeof host>>) {
  const started = latch();
  const release = latch();
  offline.answer.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
  });
  const busy = f.agui.runHeadless(f.threadId, 'hold the active offline reply', { cwd: f.project });
  await started.promise;
  return { release: release.resolve, busy };
}

function countingToolExtension(
  event: string,
  mode: 'sequential' | 'parallel',
  holdPolicy: boolean,
  nested = false,
  holdNested?: 'parent' | 'start',
) {
  return `import process from 'node:process';
    export default function (pi) {
      for (const name of ['count_first', 'count_second']) {
        pi.registerTool({
          name, label: name, description: 'Count this offline fixture invocation.',
          parameters: { type: 'object', properties: {} },
          executionMode: '${mode}',
          async execute(_id, _params, _signal, _update, ctx) {
            process.emit('${event}', name);
            if (${nested} && name === 'count_first') {
              if (${holdNested === 'parent'}) await new Promise(resolve => process.emit('${event}-hold', resolve));
              await ctx.executeTool('count_second', {});
            }
            return { content: [{ type: 'text', text: 'counted' }], details: {} };
          },
        });
      }
      pi.on('tool_execution_start', async ({ parentToolCallId, toolName }) => {
        if (!parentToolCallId) return;
        process.emit('${event}-nested-start', toolName);
        if (${holdNested === 'start'}) await new Promise(resolve => process.emit('${event}-hold', resolve));
      });
      if (${holdPolicy}) {
        pi.on('tool_call', async (event, ctx) => {
          process.emit('${event}-policy', event.toolName);
          if (event.toolName === 'count_second') await ctx.ui.confirm('Hold tool policy', 'fixture');
        });
      }
    }`;
}

it.each(['parent', 'start'] as const)(
  'fences nested admission and policy when continuity is lost at the held %s',
  async (held) => {
    const event = `t18-nested-admission-${randomUUID()}`;
    const execute = vi.fn();
    const start = vi.fn();
    const policy = vi.fn();
    const f = await host(countingToolExtension(event, 'parallel', true, true, held));
    const entered = latch();
    let release: (() => void) | undefined;
    const hold = (resume: () => void) => {
      release = resume;
      entered.resolve();
    };
    const dialog = latch();
    let leaveDialog: (() => void) | undefined;
    process.on(event, execute);
    process.on(`${event}-nested-start`, start);
    process.on(`${event}-policy`, policy);
    process.on(`${event}-hold`, hold);
    offline.answer.mockResolvedValueOnce(toolReply('count_first'));
    const input = f.intent('hold the nested tool before policy');
    const witness = openWorkWitness(f.storage.continuity.path);
    f.enqueue(input);
    const drain = f.service.drain();
    try {
      await drain;
      await entered.promise;
      expect(execute.mock.calls).toEqual([['count_first']]);
      const admittedStarts = held === 'start' ? [['count_second']] : [];
      expect(start.mock.calls).toEqual(admittedStarts);
      expect(policy.mock.calls).toEqual([['count_first']]);
      expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(0);
      const receipt = f.attempt(input);
      expect(receipt).toMatchObject({ state: 'visible', proof_json: expect.any(String) });
      const before = f.entries();
      const prompt = f.sessions.whenPromptDone(f.threadId)?.catch((error: Error) => {
        expect(error.message).toBe('REGISTER_UNAVAILABLE');
      });
      expect(prompt).toBeDefined();
      leaveDialog = f.sessions.onDialogRequested(f.threadId, dialog.resolve);
      witness.prepare('DELETE FROM continuity').run();
      release?.();
      const opened = await Promise.race([prompt?.then(() => false), dialog.promise.then(() => true)]);
      // Release an unexpected dialog on R4 so the red still joins the SDK run.
      const [pending] = f.sessions.pendingDialogs(f.threadId);
      if (pending) f.sessions.answerDialog(f.threadId, pending.id, { status: 'resolved', confirmed: true });
      await prompt;
      expect({ starts: start.mock.calls, policy: policy.mock.calls, opened }).toEqual({
        starts: admittedStarts,
        policy: [['count_first']],
        opened: false,
      });
      expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(0);
      expect(execute.mock.calls).toEqual([['count_first']]);
      expect(f.entries()).toEqual(before);
      expect(f.attempt(input)).toEqual(receipt);
      expect(await f.agui.runHeadless(f.threadId, 'ordinary after nested denial', { cwd: f.project })).toEqual({
        status: 'finished',
      });
      expect(offline.answer).toHaveBeenCalledTimes(2);
    } finally {
      release?.();
      const [pending] = f.sessions.pendingDialogs(f.threadId);
      if (pending) f.sessions.answerDialog(f.threadId, pending.id, { status: 'resolved', confirmed: true });
      leaveDialog?.();
      process.off(event, execute);
      process.off(`${event}-nested-start`, start);
      process.off(`${event}-policy`, policy);
      process.off(`${event}-hold`, hold);
      witness.close();
      await drain;
    }
  },
);

it('stops a successful late assistant response before its new tool can act', async () => {
  const event = `t18-count-tool-${randomUUID()}`;
  const execute = vi.fn();
  const f = await host(countingToolExtension(event, 'parallel', false));
  const entered = latch();
  const release = latch();
  offline.answer.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return toolReply('count_first');
  });
  process.on(event, execute);
  const input = f.intent('late successful tool response');
  const witness = openWorkWitness(f.storage.continuity.path);
  f.enqueue(input);
  const drain = f.service.drain();
  try {
    await entered.promise;
    await drain;
    const receipt = f.attempt(input);
    expect(receipt).toMatchObject({ state: 'visible', proof_json: expect.any(String) });
    const transcript = f.entries();
    const prompt = f.sessions.whenPromptDone(f.threadId);
    expect(prompt).toBeDefined();
    witness.prepare('DELETE FROM continuity').run();
    release.resolve();
    await prompt?.catch((error: Error) => expect(error.message).toBe('REGISTER_UNAVAILABLE'));
    expect(execute).not.toHaveBeenCalled();
    expect(f.entries()).toEqual(transcript);
    expect(f.attempt(input)).toEqual(receipt);
    expect(await f.agui.runHeadless(f.threadId, 'ordinary after a revoked response', { cwd: f.project })).toEqual({
      status: 'finished',
    });
    expect(offline.answer).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
    process.off(event, execute);
    witness.close();
    await drain;
  }
});

it.each([
  ['sequential', 'missing'],
  ['parallel', 'missing'],
  ['parallel', 'retired'],
  ['parallel', 'nested'],
] as const)('fences the actual %s tool handoff after held policy with %s ownership', async (mode, outcome) => {
  const event = `t18-count-policy-${randomUUID()}`;
  const execute = vi.fn();
  const policy = vi.fn();
  const f = await host(countingToolExtension(event, mode, true, outcome === 'nested'));
  const names =
    outcome === 'nested' ? ['count_first'] : mode === 'parallel' ? ['count_first', 'count_second'] : ['count_second'];
  offline.answer.mockResolvedValueOnce(toolReply(...names));
  process.on(event, execute);
  process.on(`${event}-policy`, policy);
  const input = f.intent('hold before actual tool execution');
  const witness = openWorkWitness(f.storage.continuity.path);
  f.enqueue(input);
  const drain = f.service.drain();
  try {
    await drain;
    await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1));
    expect(policy.mock.calls.map(([name]) => name)).toEqual(
      mode === 'parallel' ? ['count_first', 'count_second'] : ['count_second'],
    );
    const beforeExecution = outcome === 'nested' ? [['count_first']] : [];
    expect(execute.mock.calls).toEqual(beforeExecution);
    const receipt = f.attempt(input);
    expect(receipt).toMatchObject({ state: 'visible', proof_json: expect.any(String) });
    const file = f.sessions.stats(f.threadId).sessionFile!;
    const before = readFileSync(file, 'utf8');
    const prompt = f.sessions.whenPromptDone(f.threadId)?.catch(() => undefined);
    expect(prompt).toBeDefined();
    if (outcome === 'retired') {
      await f.close();
      f.storage.open();
    } else {
      witness.prepare('DELETE FROM continuity').run();
      const [dialog] = f.sessions.pendingDialogs(f.threadId);
      f.sessions.answerDialog(f.threadId, dialog.id, { status: 'resolved', confirmed: true });
    }
    await prompt;
    expect(execute.mock.calls).toEqual(beforeExecution);
    expect(offline.answer).toHaveBeenCalledTimes(1);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(f.attempt(input)).toEqual(receipt);
    if (outcome === 'retired') f.storage.close();
  } finally {
    if (outcome !== 'retired') {
      const [dialog] = f.sessions.pendingDialogs(f.threadId);
      if (dialog) f.sessions.answerDialog(f.threadId, dialog.id, { status: 'resolved', confirmed: true });
    }
    process.off(event, execute);
    process.off(`${event}-policy`, policy);
    witness.close();
    await drain;
  }
});

it.each(['tracked', 'untracked'] as const)(
  'executes current %s tool work through ordinary SDK settlement',
  async (owner) => {
    const event = `t18-count-live-${randomUUID()}`;
    const execute = vi.fn();
    const f = await host(countingToolExtension(event, 'parallel', false, true));
    offline.answer.mockResolvedValueOnce(toolReply('count_first'));
    process.on(event, execute);
    try {
      if (owner === 'tracked') {
        const input = f.intent('current tracked tool');
        f.enqueue(input);
        await f.service.drain();
        await f.sessions.whenPromptDone(f.threadId);
        expect(f.status(input)).toBe('visible');
      } else {
        expect(await f.agui.runHeadless(f.threadId, 'ordinary tool turn', { cwd: f.project })).toEqual({
          status: 'finished',
        });
      }
      expect(execute.mock.calls).toEqual([['count_first'], ['count_second']]);
      expect(offline.answer).toHaveBeenCalledTimes(2);
    } finally {
      process.off(event, execute);
    }
  },
);

it('binds one host artifact and proves distinct identical rewritten prompts from their actual saved entries', async () => {
  const f = await host(`export default function (pi) {
    pi.on('input', (event) => ({ action: 'transform', text: 'rewritten:' + event.text }));
  }`);
  const one = f.intent('identical', {
    fileRefs: ['fixture.txt'],
    chips: [{ kind: 'prompt', name: 'fixture', pinned: false }],
  });
  const two = f.intent('identical', { fileRefs: one.fileRefs, chips: one.chips });
  for (const input of [one, two]) {
    f.enqueue(input);
    await f.service.drain();
    await vi.waitFor(() => expect(f.status(input)).toBe('visible'));
    await f.sessions.whenPromptDone(f.threadId);
  }
  const original = f.storage.repository.intake(one.requestId);
  const prepared = f.storage.repository.prepared(one.requestId);
  expect(original).toEqual(one);
  expect(prepared?.artifact.text).toContain('ORIGINAL FILE');
  expect(prepared?.artifact.text).toContain('ORIGINAL TEMPLATE');
  const proofs = [one, two].map((input) => JSON.parse(f.attempt(input)!.proof_json!));
  expect(proofs[0].messageId).not.toBe(proofs[1].messageId);
  const users = f.entries().filter((entry) => entry.type === 'message' && entry.message.role === 'user');
  expect(users.map((entry) => entry.id)).toEqual(proofs.map((proof) => proof.messageId));
  expect(users[0].message.content).toEqual(users[1].message.content);
  expect(users[0].message.content[0].text).toContain('rewritten:');
  expect(f.service.receive(one).status).toBe('visible');
  await f.service.drain();
  expect(offline.answer).toHaveBeenCalledTimes(2);
});

it('records SDK acceptance for busy steer and follow-up before exact late append', async () => {
  const f = await host();
  const result = vi.fn();
  f.agui.trackedWorkResults$.subscribe(result);
  const release = latch();
  const modelStarted = latch();
  offline.answer.mockImplementationOnce(async () => {
    modelStarted.resolve();
    await release.promise;
  });
  const first = f.agui.runHeadless(f.threadId, 'untracked start', { cwd: f.project });
  await modelStarted.promise;
  try {
    const steer = f.intent('identical busy');
    const followUp = f.intent('identical busy', { options: { delivery: 'followUp' } });
    for (const input of [steer, followUp]) {
      f.enqueue(input);
      await f.service.drain();
      expect(f.status(input)).toBe('queued');
      expect(f.attempt(input)).toMatchObject({ state: 'sdkAccepted', proof_json: null });
    }
    await expect(f.sessions.clearQueued(f.threadId)).rejects.toThrow('queue changed');
    release.resolve();
    await first;
    expect(result).not.toHaveBeenCalled();
    expect(f.retainWorkResult).not.toHaveBeenCalled();
    expect(f.status(steer)).toBe('visible');
    expect(f.status(followUp)).toBe('visible');
    const proofs = [steer, followUp].map((input) => JSON.parse(f.attempt(input)!.proof_json!));
    expect(proofs[0].messageId).not.toBe(proofs[1].messageId);
    expect(
      f
        .entries()
        .filter((entry) => entry.type === 'message' && entry.message.role === 'user')
        .slice(1)
        .map((entry) => entry.id),
    ).toEqual(proofs.map((proof) => proof.messageId));
  } finally {
    release.resolve();
    await first;
  }
});

it('withholds results when a separate input joins a tracked runner turn', async () => {
  const f = await host();
  const result = vi.fn();
  f.agui.trackedWorkResults$.subscribe(result);
  const release = latch();
  const modelStarted = latch();
  offline.answer.mockImplementationOnce(async () => {
    modelStarted.resolve();
    await release.promise;
  });
  const first = f.intent('tracked prompt');
  f.enqueue(first);
  await f.service.drain();
  await modelStarted.promise;
  try {
    const followUp = f.intent('separate follow-up', { options: { delivery: 'followUp' } });
    f.enqueue(followUp);
    await f.service.drain();
    expect(f.status(followUp)).toBe('queued');
    release.resolve();
    await f.sessions.whenPromptDone(f.threadId);
    await vi.waitFor(() => expect(f.log.lastRun(f.threadId)?.status).toBe('finished'));
    expect(f.status(followUp)).toBe('visible');
    expect(result).not.toHaveBeenCalled();
    expect(f.retainWorkResult).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
});

it('fences an accepted follow-up held before append when the independent witness disappears', async () => {
  const f = await host(`export default function (pi) {
    pi.on('message_end', async ({ message }, ctx) => {
      if (message.role !== 'user' || message.content[0]?.text !== 'held accepted follow-up') return;
      await ctx.ui.confirm('Hold accepted append', 'fixture');
    });
  }`);
  const started = latch();
  const release = latch();
  offline.answer.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
  });
  const busy = f.agui.runHeadless(f.threadId, 'independent turn', { cwd: f.project });
  await started.promise;
  const input = f.intent('held accepted follow-up', { options: { delivery: 'followUp' } });
  const witness = openWorkWitness(f.storage.continuity.path);
  try {
    f.enqueue(input);
    await f.service.drain();
    const accepted = f.attempt(input);
    expect(accepted).toMatchObject({ state: 'sdkAccepted', proof_json: null });
    release.resolve();
    await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1));
    const prompt = f.sessions.whenPromptDone(f.threadId)?.catch((error: Error) => {
      expect(error).toMatchObject({ message: 'REGISTER_UNAVAILABLE' });
    });
    const beforeAppend = f.entries();
    witness.prepare('DELETE FROM continuity').run();
    const [dialog] = f.sessions.pendingDialogs(f.threadId);
    f.sessions.answerDialog(f.threadId, dialog.id, { status: 'resolved', confirmed: true });
    await busy;
    await prompt;
    expect(offline.answer).toHaveBeenCalledTimes(1);
    expect(f.entries()).toEqual(beforeAppend);
    expect(f.attempt(input)).toEqual(accepted);
    expect(() => f.status(input)).toThrow('REGISTER_UNAVAILABLE');
    expect(await f.agui.runHeadless(f.threadId, 'ordinary turn after the fence', { cwd: f.project })).toEqual({
      status: 'finished',
    });
    expect(offline.answer).toHaveBeenCalledTimes(2);
  } finally {
    const [dialog] = f.sessions.pendingDialogs(f.threadId);
    if (dialog) f.sessions.answerDialog(f.threadId, dialog.id, { status: 'resolved', confirmed: true });
    witness.close();
    release.resolve();
    await busy;
  }
});

it('stops held input after retirement before it can start eligible compaction', async () => {
  const f = await host(`export default function (pi) {
    pi.on('input', async (_, ctx) => {
      await ctx.ui.confirm('Hold input before compaction', 'fixture');
      return { action: 'continue' };
    });
  }`);
  const file = await openWithCompactionHistory(f);
  const initial = readFileSync(file, 'utf8');
  const input = f.intent('never start pre-core compaction');
  f.enqueue(input);
  const drain = f.service.drain().catch((error: Error) => error);
  await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1));
  const prompt = f.sessions.whenPromptDone(f.threadId)?.catch(() => undefined);
  await f.close();
  await drain;
  await prompt;
  expect(offline.answer).not.toHaveBeenCalled();
  expect(readFileSync(file, 'utf8')).toBe(initial);
  f.storage.open();
  try {
    f.storage.repository.recover();
    expect(f.attempt(input)).toMatchObject({ state: 'unknown', proof_json: null });
  } finally {
    f.storage.close();
  }
});

it.each(['prompt auth', 'compaction auth', 'compaction stream'] as const)(
  'fences a cancelled tracked prompt held at %s',
  async (boundary) => {
    const f = await host();
    const file = await openWithCompactionHistory(f);
    const initial = readFileSync(file, 'utf8');
    const runtime = offline.runtimes[0];
    const entered = latch();
    const release = latch();
    const hold = async () => {
      entered.resolve();
      await release.promise;
    };
    if (boundary === 'prompt auth') {
      runtime.hasConfiguredAuth = () => false;
      runtime.checkAuth = async () => {
        await hold();
        return { type: 'api_key', source: 'fixture' };
      };
    } else if (boundary === 'compaction auth') {
      runtime.getAuth = async () => {
        await hold();
        return undefined;
      };
    } else {
      offline.answer.mockImplementationOnce(hold);
    }
    const input = f.intent('cancel during ' + boundary);
    f.enqueue(input);
    const drain = f.service.drain().catch((error: Error) => error);
    try {
      await entered.promise;
      expect(f.attempt(input)).toMatchObject({ state: 'invoking', proof_json: null });
      const prompt = f.sessions.whenPromptDone(f.threadId)?.catch(() => undefined);
      const cancelled = f.service.cancelBeforeSdk(input.requestId, input.threadRef).catch((error: Error) => error);
      release.resolve();
      expect(await cancelled).toMatchObject({ message: 'UNSAFE_ATTEMPT' });
      await prompt;
      await drain;
      expect(offline.answer).toHaveBeenCalledTimes(boundary === 'compaction stream' ? 1 : 0);
      expect(readFileSync(file, 'utf8')).toBe(initial);
      expect(f.status(input)).toBe('unknown');
    } finally {
      release.resolve();
      await drain;
    }
  },
);

it.each(['current', 'lost', 'retired'] as const)(
  'checks the exact appended owner at the real lazy provider call (%s)',
  async (owner) => {
    const f = await host();
    await f.sessions.open(f.threadId, { cwd: f.project });
    const runtime = offline.runtimes[0];
    const enterAuth = latch();
    const releaseAuth = latch();
    const providerStream = vi.fn(runtime.streamSimple.bind(runtime));
    const runtimePrototype = Object.getPrototypeOf(runtime) as typeof runtime;
    runtime.streamSimple = runtimePrototype.streamSimple.bind(runtime);
    runtime.getAuth = async () => {
      enterAuth.resolve();
      await releaseAuth.promise;
      return { auth: { apiKey: 'fixture' } };
    };
    // Keep ModelRuntime's real lazy preparation/dispatch. Replace only the network entry with an offline response.
    const { models } = runtime as unknown as { models: Pick<typeof runtime, 'getProvider'> };
    const getProvider = models.getProvider.bind(models);
    models.getProvider = (id) => {
      const provider = getProvider(id);
      return provider && Object.freeze({ ...provider, streamSimple: providerStream });
    };
    const input = f.intent('commit this receipt before provider auth');
    f.enqueue(input);
    const drain = f.service.drain();
    const witness = openWorkWitness(f.storage.continuity.path);
    try {
      await enterAuth.promise;
      await drain;
      const receipt = f.attempt(input);
      expect(receipt).toMatchObject({ state: 'visible', proof_json: expect.any(String) });
      const file = f.sessions.stats(f.threadId).sessionFile!;
      const afterAppend = readFileSync(file, 'utf8');
      const prompt = f.sessions.whenPromptDone(f.threadId)?.catch(() => undefined);
      if (owner === 'lost') witness.prepare('DELETE FROM continuity').run();
      if (owner === 'retired') await f.close();
      releaseAuth.resolve();
      await prompt;
      expect(providerStream).toHaveBeenCalledTimes(owner === 'current' ? 1 : 0);
      if (owner !== 'current') expect(readFileSync(file, 'utf8')).toBe(afterAppend);
      if (owner === 'retired') f.storage.open();
      expect(f.attempt(input)).toEqual(receipt);
      if (owner === 'retired') f.storage.close();
    } finally {
      witness.close();
      releaseAuth.resolve();
      await drain;
    }
  },
);

it('keeps handled input unknown when an extension sends identical text and forges a custom entry', async () => {
  const f = await host(`export default function (pi) {
    pi.on('input', (event) => {
      if (event.source !== 'interactive') return { action: 'continue' };
      pi.appendEntry('pi-kit.t15-spike-receipt', { messageId: 'forged', requestId: 'forged' });
      pi.sendUserMessage(event.text);
      return { action: 'handled' };
    });
  }`);
  const input = f.intent('identical nested message');
  f.enqueue(input);
  await f.service.drain();
  await vi.waitFor(() => expect(offline.answer).toHaveBeenCalledTimes(1));
  await f.sessions.whenPromptDone(f.threadId);
  expect(f.attempt(input)).toMatchObject({ state: 'handled', proof_json: null });
  expect(f.status(input)).toBe('unknown');
  expect(f.entries().some((entry) => entry.customType === 'pi-kit.t15-spike-receipt')).toBe(true);
  expect(f.entries().filter((entry) => entry.type === 'message' && entry.message.role === 'user')).toHaveLength(1);
});

it('waits behind the real pre-prompt run and prepares once after it reroutes idle', async () => {
  const f = await host();
  const firstReady = latch();
  const firstRelease = latch();
  vi.spyOn(f.runner, 'beforePrompt').mockImplementationOnce(async () => {
    firstReady.resolve();
    await firstRelease.promise;
    return false;
  });
  const first = f.agui.runHeadless(f.threadId, 'never reaches pi', { cwd: f.project });
  await firstReady.promise;
  const input = f.intent('rerouted after the old run', { fileRefs: ['fixture.txt'] });
  f.enqueue(input);
  const drain = f.service.drain();
  try {
    expect(f.storage.repository.prepared(input.requestId)).toBeUndefined();
    expect(f.resolver.prepareRun).toHaveBeenCalledTimes(1);
    writeFileSync(join(f.project, 'fixture.txt'), 'CHANGED DURING WAIT');
  } finally {
    firstRelease.resolve();
  }
  await first;
  await drain;
  await vi.waitFor(() => expect(f.status(input)).toBe('visible'));
  expect(f.resolver.prepareRun).toHaveBeenCalledTimes(2);
  expect(f.storage.repository.prepared(input.requestId)?.artifact.text).toContain('CHANGED DURING WAIT');
  expect(f.entries().filter((entry) => entry.type === 'message' && entry.message.role === 'user')).toHaveLength(1);
});

it('reuses the busy-path artifact on an explicitly confirmed safe retry after it becomes idle', async () => {
  const f = await host();
  const modelStarted = latch();
  const releaseModel = latch();
  offline.answer.mockImplementationOnce(async () => {
    modelStarted.resolve();
    await releaseModel.promise;
  });
  const first = f.agui.runHeadless(f.threadId, 'busy fixture', { cwd: f.project });
  await modelStarted.promise;
  const gateReached = latch();
  const releaseGate = latch();
  const original = f.sessions.steer.bind(f.sessions);
  vi.spyOn(f.sessions, 'steer').mockImplementationOnce(async (...args) => {
    gateReached.resolve();
    await releaseGate.promise;
    return original(...args);
  });
  const input = f.intent('same intake', {
    fileRefs: ['fixture.txt'],
    chips: [{ kind: 'prompt', name: 'fixture', pinned: false }],
  });
  const resources = vi.spyOn(f.sessions, 'chipResources');
  const scope = { actor: 'trusted-host', requestId: input.requestId, threadRef: input.threadRef };
  const assertAccess = () => true as const;
  const confirmations = new WorkDeliveryConfirmations(f.service);
  f.service.receiveAndQueue(input, { actor: scope.actor, assertAccess });
  const draining = f.service.drain().catch((error: Error) => error);
  try {
    await gateReached.promise;
    expect(f.attempt(input)?.state).toBe('claimed');
    const cancel = f.service.cancelBeforeSdk(input.requestId, input.threadRef);
    releaseGate.resolve();
    const failed = await cancel;
    expect(await draining).toMatchObject({ message: 'CONTINUATION_CANCELLED' });
    expect(failed).toMatchObject({ status: 'failed', retry: 'sameIdAfterConfirmation' });
    const prepared = f.storage.repository.prepared(input.requestId);
    expect(prepared?.artifact.text).toContain('ORIGINAL FILE');
    expect(prepared?.artifact.text).toContain('ORIGINAL TEMPLATE');
    writeFileSync(join(f.project, 'fixture.txt'), 'CHANGED FILE');
    writeFileSync(join(f.agentDir, 'prompts', 'fixture.md'), 'CHANGED TEMPLATE');
    const proof = confirmations.issue(scope, failed.deliveryRevision, assertAccess);
    const { expiresAt, ...publicBinding } = proof;
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(proof.previousAttemptId).toBe(f.attempt(input)!.attempt_id);
    const binding = { ...publicBinding, callerId: scope.actor };
    await expect(confirmations.retry({ ...binding, callerId: 'different-host' }, assertAccess)).rejects.toThrow();
    releaseModel.resolve();
    await first;
    await expect(confirmations.retry(binding, assertAccess)).resolves.toMatchObject({ kind: 'accepted' });
    await expect(confirmations.retry(binding, assertAccess)).resolves.toMatchObject({ kind: 'observed' });

    await vi.waitFor(() => expect(f.status(input)).toBe('visible'));
    expect(resources).toHaveBeenCalledTimes(1);
    expect(f.storage.repository.prepared(input.requestId)).toEqual(prepared);
    const latest = f
      .entries()
      .filter((entry) => entry.type === 'message' && entry.message.role === 'user')
      .at(-1);
    expect(latest.message.content[0].text).toBe(prepared?.artifact.text);
  } finally {
    releaseGate.resolve();
    releaseModel.resolve();
    await first;
    await draining;
  }
}, 45_000);

it('joins a held real runner preparation before app.close closes SQLite', async () => {
  const f = await host();
  const reached = latch();
  const release = latch();
  f.resolver.prepareRun.mockImplementationOnce(async () => {
    reached.resolve();
    await release.promise;
    return { cwd: f.project, sessionPath: join(f.project, 'draft.jsonl'), title: undefined };
  });
  const input = f.intent('never invoke after app.close');
  f.enqueue(input);
  const drain = f.service.drain().catch((error: Error) => error);
  await reached.promise;
  const closed = f.close();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.storage.database.db.open).toBe(true);
    expect(f.attempt(input)).toBeUndefined();
  } finally {
    release.resolve();
  }
  await closed;
  await drain;
  expect(f.storage.database.db.open).toBe(false);
  expect(offline.answer).not.toHaveBeenCalled();
  f.storage.open();
  try {
    expect(f.storage.repository.queued()).toEqual([input]);
  } finally {
    f.storage.close();
  }
});

it.each(['input', 'before_agent_start', 'message_end'] as const)(
  'retires an SDK callback held by %s during actual app shutdown',
  async (event) => {
    const f = await host(`export default function (pi) {
      pi.on('${event}', async (event, ctx) => {
        if (event.message && event.message.role !== 'user') return;
        await ctx.ui.confirm('Hold delivery', 'fixture');
        return { action: 'continue' };
      });
    }`);
    const input = f.intent('held through shutdown');
    f.enqueue(input);
    const drain = f.service.drain().catch((error: Error) => error);
    await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1));
    expect(f.attempt(input)).toMatchObject({ state: 'invoking', proof_json: null });
    const prompt = f.sessions.whenPromptDone(f.threadId);
    const sessionFile = f.sessions.stats(f.threadId).sessionFile!;
    await f.close();
    await drain;
    await prompt?.catch(() => undefined);
    expect(f.storage.database.db.open).toBe(false);
    const saved = existsSync(sessionFile) ? readFileSync(sessionFile, 'utf8') : '';
    expect(saved).not.toContain(input.text);
    f.storage.open();
    try {
      f.storage.repository.recover();
      expect(f.storage.repository.status(input.requestId, input.threadRef)).toMatchObject({
        delivery: { status: 'unknown' },
      });
      expect(f.attempt(input)).toMatchObject({ state: 'unknown', proof_json: null });
      expect(offline.answer).not.toHaveBeenCalled();
    } finally {
      f.storage.close();
    }
  },
);

it.each(['stale', 'missing'] as const)(
  'denies low-level enqueue when the real independent witness becomes %s during SDK input',
  async (condition) => {
    const f = await host(`export default function (pi) {
      pi.on('input', async (event, ctx) => {
        if (event.text !== 'hold inside SDK') return { action: 'continue' };
        await ctx.ui.confirm('Hold delivery', 'fixture');
        return { action: 'continue' };
      });
    }`);
    const started = latch();
    const release = latch();
    offline.answer.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
    });
    const busy = f.agui.runHeadless(f.threadId, 'busy before stale witness', { cwd: f.project });
    await started.promise;
    const witness = openWorkWitness(f.storage.continuity.path);
    const before = witness.prepare('SELECT record_json FROM continuity').get() as { record_json: string };
    const input = f.intent('hold inside SDK');
    f.enqueue(input);
    const drain = f.service.drain().catch((error: Error) => error);
    try {
      await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1));
      expect(f.attempt(input)).toMatchObject({ state: 'invoking', proof_json: null });
      if (condition === 'missing') witness.prepare('DELETE FROM continuity').run();
      else witness.prepare('UPDATE continuity SET record_json = ?').run(before.record_json);
      const [dialog] = f.sessions.pendingDialogs(f.threadId);
      f.sessions.answerDialog(f.threadId, dialog.id, { status: 'resolved', confirmed: true });
      expect(await drain).toMatchObject({ message: 'REGISTER_UNAVAILABLE' });
      expect(f.sessions.queue(f.threadId)).toEqual({ steering: [], followUp: [] });
      expect(f.attempt(input)).toMatchObject({ state: 'invoking', proof_json: null });
      expect(() => f.status(input)).toThrow('REGISTER_UNAVAILABLE');
    } finally {
      witness.close();
      release.resolve();
      await busy;
    }
  },
);

it('uses the busy SDK prompt option if an independent turn starts after idle runner routing', async () => {
  const f = await host();
  const result = vi.fn();
  f.agui.trackedWorkResults$.subscribe(result);
  const prepared = latch();
  const route = latch();
  vi.spyOn(f.runner, 'beforePrompt').mockImplementationOnce(async () => {
    prepared.resolve();
    await route.promise;
    return true;
  });
  const input = f.intent('raced into SDK follow-up', { options: { delivery: 'followUp' } });
  f.enqueue(input);
  const drain = f.service.drain();
  await prepared.promise;
  const modelStarted = latch();
  const release = latch();
  offline.answer.mockImplementationOnce(async () => {
    modelStarted.resolve();
    await release.promise;
  });
  const untracked = f.sessions.prompt(f.threadId, 'independent turn');
  await modelStarted.promise;
  try {
    route.resolve();
    await drain;
    expect(f.sessions.queue(f.threadId)).toMatchObject({ steering: [], followUp: [input.text] });
    expect(f.attempt(input)).toMatchObject({ state: 'sdkAccepted', proof_json: null });
    release.resolve();
    await untracked;
    expect(f.status(input)).toBe('visible');
    expect(result).not.toHaveBeenCalled();
    expect(f.retainWorkResult).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await untracked;
  }
});

it.each(['file', 'header', 'entry', 'role', 'content'] as const)(
  'fails closed when the actual append return has a missing or changed %s on disk',
  async (change) => {
    const f = await host();
    const pi = await loadPi();
    const append = pi.SessionManager.prototype.appendMessage;
    vi.spyOn(pi.SessionManager.prototype, 'appendMessage').mockImplementation(function (
      this: ReturnType<PiModule['SessionManager']['create']>,
      message,
    ) {
      const messageId = append.call(this, message);
      if (message.role !== 'user') return messageId;
      const file = this.getSessionFile()!;
      if (change === 'file') unlinkSync(file);
      else {
        let entries = readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        const saved = entries.find((entry) => entry.id === messageId);
        if (change === 'header') entries[0].id = 'changed';
        if (change === 'entry') entries = entries.filter((entry) => entry.id !== messageId);
        if (change === 'role') saved.message.role = 'assistant';
        if (change === 'content') saved.message.content = [{ type: 'text', text: 'changed' }];
        writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      }
      return messageId;
    });
    const input = f.intent('check exact disk entry');
    f.enqueue(input);
    await f.service.drain();
    await f.sessions.whenPromptDone(f.threadId);
    expect(f.attempt(input)).toMatchObject({ state: 'invoking', proof_json: null });
    expect(f.status(input)).toBe('unknown');
    expect(f.service.receive(input).status).toBe('unknown');
  },
);

it('retains ownership across an AG-UI interrupt while the real SDK is still awaiting input', async () => {
  const f = await host(`export default function (pi) {
    pi.on('input', async (_event, ctx) => {
      await ctx.ui.confirm('Resume this delivery', 'fixture');
      return { action: 'continue' };
    });
  }`);
  const input = f.intent('continues through the interrupt');
  f.enqueue(input);
  let settled = false;
  const drain = f.service.drain().finally(() => {
    settled = true;
  });
  await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1));
  await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId, true)).toHaveLength(0));
  expect(settled).toBe(false);
  const [dialog] = f.sessions.pendingDialogs(f.threadId);
  f.sessions.answerDialog(f.threadId, dialog.id, { status: 'resolved', confirmed: true });
  await drain;
  await vi.waitFor(() => expect(f.status(input)).toBe('visible'));
  expect(offline.answer).toHaveBeenCalledTimes(1);
});

it('resumes only the exact outstanding typed question on its tracked run', async () => {
  const f = await host();
  const result = vi.fn();
  f.agui.trackedWorkResults$.subscribe(result);
  offline.answer.mockResolvedValueOnce({
    ...toolReply('ask_user'),
    content: [
      {
        type: 'toolCall',
        id: 'choice',
        name: 'ask_user',
        arguments: { question: 'Which scope?', options: ['A', 'B'] },
      },
    ],
  });
  const intake = f.intent('ask for the scope');
  f.enqueue(intake);
  await f.service.drain();
  await vi.waitFor(() => expect(result).toHaveBeenCalledTimes(1));
  const [question] = f.sessions.pendingDialogs(f.threadId);
  const first = result.mock.calls[0][0];
  expect(first).toMatchObject({
    status: 'inputNeeded',
    requestId: intake.requestId,
    threadRef: intake.threadRef,
    questions: [{ interruptId: question.id, text: 'Which scope?', answer: { type: 'select', options: ['A', 'B'] } }],
  });

  const answer = {
    requestId: intake.requestId,
    threadRef: intake.threadRef,
    runId: first.runId,
    interruptId: question.id,
    value: 'A',
  };
  const signal = new AbortController().signal;
  const access = vi.fn();
  expect(f.agui.isTrackedWorkQuestionPending(answer, question.id)).toBe(true);
  expect(f.agui.isTrackedWorkQuestionPending({ ...answer, runId: randomUUID() }, question.id)).toBe(false);
  expect(f.agui.isTrackedWorkQuestionPending({ ...answer, requestId: randomUUID() }, question.id)).toBe(false);
  expect(
    f.agui.isTrackedWorkQuestionPending(
      { ...answer, threadRef: { ...answer.threadRef, threadId: randomUUID() } },
      question.id,
    ),
  ).toBe(false);
  expect(f.agui.isTrackedWorkQuestionPending(answer, randomUUID())).toBe(false);
  await expect(f.agui.resumeTrackedWork({ ...answer, runId: randomUUID() }, signal, access)).resolves.toBe(false);
  await expect(f.agui.resumeTrackedWork({ ...answer, value: 'C' }, signal, access)).resolves.toBe(false);
  expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1);

  const admitted = latch();
  const release = latch();
  const run = PiAgent.prototype.run;
  const delayed = vi.spyOn(PiAgent.prototype, 'run').mockImplementationOnce(function (this: PiAgent, input) {
    return defer(() => {
      admitted.resolve();
      return from(release.promise);
    }).pipe(switchMap(() => run.call(this, input)));
  });
  let revoked = false;
  let settled = false;
  const held = f.agui
    .resumeTrackedWork(answer, signal, () => {
      if (revoked) throw new Error('Revoked');
    })
    .finally(() => {
      settled = true;
    });
  await admitted.promise;
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    revoked = true;
  } finally {
    release.resolve();
    delayed.mockRestore();
  }
  await expect(held).resolves.toBe(false);
  expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1);
  expect(result).toHaveBeenCalledTimes(1);

  access.mockClear();
  await expect(f.agui.resumeTrackedWork(answer, signal, access)).resolves.toBe(true);
  expect(access).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expect(result).toHaveBeenCalledTimes(2));
  expect(result.mock.calls[1][0]).toMatchObject({
    status: 'completed',
    requestId: intake.requestId,
    threadRef: intake.threadRef,
  });
  expect(result.mock.calls[1][0].runId).not.toBe(first.runId);
  expect(f.agui.isTrackedWorkQuestionPending(answer, question.id)).toBe(false);
  await expect(f.agui.resumeTrackedWork(answer, signal, access)).resolves.toBe(false);
  expect(offline.answer).toHaveBeenCalledTimes(2);
}, 45_000);

it('publishes a tracked queue announcement only after the actual SDK enqueue is recorded', async () => {
  const f = await host();
  const started = latch();
  const release = latch();
  offline.answer.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
  });
  const busy = f.agui.runHeadless(f.threadId, 'busy before announcement', { cwd: f.project });
  await started.promise;
  const input = f.intent('announce tracked');
  const observed: string[] = [];
  const leave = f.sessions.subscribe(f.threadId, (event) => {
    if (event.type === 'queue_update' && event.steering.includes(input.text)) {
      observed.push(f.attempt(input)?.state ?? 'missing');
    }
  });
  try {
    f.enqueue(input);
    await f.service.drain();
    expect(observed).toEqual(['sdkAccepted']);
  } finally {
    leave();
    release.resolve();
    await busy;
  }
});

it('publishes distinct stable identities for two identical accepted queue messages', async () => {
  const f = await host();
  const started = latch();
  const release = latch();
  offline.answer.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
  });
  const busy = f.agui.runHeadless(f.threadId, 'hold identical queue messages', { cwd: f.project });
  await started.promise;
  try {
    const first = f.intent('same receipt-bearing text', { options: { delivery: 'followUp' } });
    const second = f.intent(first.text, { options: first.options });
    f.enqueue(first);
    f.enqueue(second);
    await f.service.drain();
    const queue = f.sessions.queue(f.threadId);
    const accepted = (requestId: string) =>
      f.storage.database.db
        .prepare('SELECT queue_entry_id FROM work_deliveries WHERE request_id = ?')
        .get(requestId) as {
        queue_entry_id: string;
      };
    expect(accepted(first.requestId).queue_entry_id).not.toBe(accepted(second.requestId).queue_entry_id);
    expect(queue.tracked).toMatchObject({
      threadRef: first.threadRef,
      entries: [first, second].map((input) => ({
        queueEntryId: accepted(input.requestId).queue_entry_id,
        requestId: input.requestId,
        attemptId: f.attempt(input)?.attempt_id,
        kind: 'followUp',
        text: input.text,
      })),
    });
  } finally {
    release.resolve();
    await busy;
  }
});

it('rejects a stale edit after the first identical message drains and promotes the exact surviving object', async () => {
  const f = await host();
  const initial = latch();
  const releaseInitial = latch();
  const firstTurn = latch();
  const releaseFirst = latch();
  offline.answer
    .mockImplementationOnce(async () => {
      initial.resolve();
      await releaseInitial.promise;
    })
    .mockImplementationOnce(async () => {
      firstTurn.resolve();
      await releaseFirst.promise;
    });
  const busy = f.agui.runHeadless(f.threadId, 'hold first identical message after it drains', { cwd: f.project });
  await initial.promise;
  try {
    const first = f.intent('same pending object text', { options: { delivery: 'followUp' } });
    const second = f.intent(first.text, { options: first.options });
    f.enqueue(first);
    f.enqueue(second);
    await f.service.drain();
    const core = f.sessions['lifecycle'].get(f.threadId).session.agent;
    const [firstObject, secondObject] = core['followUpQueue']['messages'];
    const tracked = () => f.sessions.queue(f.threadId).tracked!;
    const target = (index: number): StableQueueTarget => {
      const snapshot = tracked();
      return {
        threadRef: snapshot.threadRef,
        expectedRevision: snapshot.revision,
        queueEntryId: snapshot.entries[index].queueEntryId,
      };
    };
    expect(tracked()?.entries).toHaveLength(2);
    expect(firstObject).not.toBe(secondObject);
    const stale = target(0);
    const staleSurvivor = target(1);
    const promote = (target: StableQueueTarget) =>
      f.sessions.editTrackedQueue(f.threadId, { kind: 'promote', target }, f.service.queueEditor());
    await expect(promote({ ...stale, threadRef: { ...stale.threadRef, instanceId: randomUUID() } })).rejects.toThrow(
      'queue changed',
    );
    await expect(promote({ ...stale, threadRef: { ...stale.threadRef, threadId: randomUUID() } })).rejects.toThrow(
      'queue changed',
    );
    await expect(
      f.sessions.promoteQueued(f.threadId, { kind: 'followUp', index: 0, text: first.text }),
    ).rejects.toThrow('queue changed');
    releaseInitial.resolve();
    await firstTurn.promise;
    expect(f.status(first)).toBe('visible');
    expect(tracked().entries).toHaveLength(1);
    expect(tracked().revision).not.toBe(stale.expectedRevision);
    await expect(promote(stale)).rejects.toThrow('queue changed');
    await expect(promote(staleSurvivor)).rejects.toThrow('queue changed');
    expect(core['followUpQueue']['messages'][0]).toBe(secondObject);
    const surviving = target(0);
    const prior = f.attempt(second);
    await promote(surviving);
    expect(core['steeringQueue']['messages'][0]).toBe(secondObject);
    expect(core['followUpQueue']['messages']).toHaveLength(0);
    expect(tracked().entries).toMatchObject([{ kind: 'steer', queueEntryId: surviving.queueEntryId }]);
    expect(f.attempt(second)).toEqual(prior);
    releaseFirst.resolve();
    await busy;
    expect(f.status(second)).toBe('visible');
    expect(JSON.parse(f.attempt(first)!.proof_json!).messageId).not.toBe(
      JSON.parse(f.attempt(second)!.proof_json!).messageId,
    );
  } finally {
    releaseInitial.resolve();
    releaseFirst.resolve();
    await busy;
  }
});

it('cancels one accepted object without touching its identical neighbor or authorizing a retry', async () => {
  const f = await host();
  const { release, busy } = await holdOfflineReply(f);
  try {
    const removed = f.intent('same cancel text', { options: { delivery: 'followUp' } });
    const retained = f.intent(removed.text, { options: removed.options });
    f.enqueue(removed);
    f.enqueue(retained);
    await f.service.drain();
    const agent = f.sessions['lifecycle'].get(f.threadId).session.agent;
    const [removedObject, retainedObject] = agent['followUpQueue']['messages'];
    const target = queuedTarget(f);
    const attemptId = f.attempt(removed)!.attempt_id;
    await f.sessions.editTrackedQueue(f.threadId, { kind: 'remove', target }, f.service.queueEditor());
    expect(agent['followUpQueue']['messages']).toHaveLength(1);
    expect(agent['followUpQueue']['messages'][0]).toBe(retainedObject);
    expect(agent['followUpQueue']['messages']).not.toContain(removedObject);
    await expect(
      Promise.resolve().then(() => agent['processEvents']({ type: 'message_start', message: removedObject })),
    ).rejects.toThrow('queue changed');
    const removedStatus = f.service.status(removed.requestId, removed.threadRef);
    expect(removedStatus).toMatchObject({
      delivery: { status: 'failed', reason: 'CANCELLED_BEFORE_DELIVERY', retry: 'notNeeded' },
    });
    if (!removedStatus.found) throw new Error('The removed receipt is missing.');
    const binding = {
      requestId: removed.requestId,
      threadRef: removed.threadRef,
      confirmationId: randomUUID(),
      expectedDeliveryRevision: removedStatus.delivery.deliveryRevision,
      callerId: 'offline-fixture',
      previousAttemptId: attemptId,
    };
    f.confirm(binding);
    await expect(f.service.retry(binding.callerId, binding)).rejects.toThrow('UNSAFE_ATTEMPT');
    release();
    await busy;
    expect(f.status(retained)).toBe('visible');
    expect(f.entries().filter((entry) => entry.message?.content?.[0]?.text === removed.text)).toHaveLength(1);
    await f.close();
    f.storage.open();
    expect(f.attempt(removed)).toMatchObject({ state: 'closed', attempt_id: attemptId });
    expect(JSON.parse(f.attempt(removed)!.proof_json!)).toMatchObject({
      state: 'excludedFromSdkQueue',
      attemptId,
      nonacceptance: 'noSdkDelivery',
    });
    expect(f.storage.repository.status(removed.requestId, removed.threadRef)).toEqual(removedStatus);
  } finally {
    release();
    await busy;
  }
});

it.each(['throw', 'reject'] as const)(
  'notifies once after a committed tracked replacement and recovers if the wake can %s',
  async (failure) => {
    const f = await host();
    const { release, busy } = await holdOfflineReply(f);
    try {
      const input = f.intent('the tracked predecessor', { options: { delivery: 'followUp' } });
      const actor = 'original-actor';
      const assertAccess = (): true => true;
      f.service.receiveAndQueue(input, { actor, assertAccess });
      await f.service.drain();
      const edit = f.service.queueEditor();
      let insideCommit = false;
      let reentrant = false;
      const wake = vi.fn(() => {
        reentrant ||= insideCommit || f.storage.database.db.inTransaction;
        if (failure === 'reject') return Promise.reject(new Error('wake lost'));
        throw new Error('wake lost');
      });
      f.service.setReplacementWake(wake);
      const change = { kind: 'replace' as const, target: queuedTarget(f), text: 'the tracked replacement' };
      const before = f.storage.registerSnapshot();
      await expect(
        f.sessions.editTrackedQueue(f.threadId, change, {
          ...edit,
          commit: (identities, replacement, exclude) =>
            edit.commit(identities, replacement, () => {
              exclude();
              throw new Error('rejected edit');
            }),
        }),
      ).rejects.toThrow('rejected edit');
      expect(wake).not.toHaveBeenCalled();
      expect(f.storage.registerSnapshot()).toEqual(before);
      await f.sessions.editTrackedQueue(f.threadId, change, {
        ...edit,
        commit: (...args) => {
          insideCommit = true;
          try {
            edit.commit(...args);
          } finally {
            insideCommit = false;
          }
        },
      });
      await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
      expect(reentrant).toBe(false);
      const [replacement] = f.storage.repository.queued();
      expect(replacement.text).toBe(change.text);
      expect(
        f.storage.database.db
          .prepare('SELECT actor FROM work_deliveries WHERE request_id = ?')
          .get(replacement.requestId),
      ).toEqual({ actor: null });
      expect(() =>
        f.service.statusForCaller(
          { actor, requestId: replacement.requestId, threadRef: replacement.threadRef },
          assertAccess,
        ),
      ).toThrow('REGISTER_UNAVAILABLE');
      expect(f.storage.database.db.prepare('SELECT * FROM work_queue_predecessors').all()).toEqual([
        { predecessor_request_id: input.requestId, replacement_request_id: replacement.requestId, ordinal: 0 },
      ]);
      f.service.recover();
      await f.service.drain();
      release();
      await busy;
      expect(f.entries().filter((entry) => entry.message?.content?.[0]?.text === change.text)).toHaveLength(1);
      expect(wake).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await busy;
    }
  },
);

it.each(['replace', 'merge'] as const)('supersedes exact predecessors and dispatches one durable %s', async (kind) => {
  const f = await host();
  const { release, busy } = await holdOfflineReply(f);
  try {
    const image = {
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    };
    const first = f.intent('superseded first', { images: [image], options: { delivery: 'followUp' } });
    const second = f.intent('superseded second', { options: first.options });
    f.enqueue(first);
    if (kind === 'merge') {
      await f.sessions.steer(f.threadId, 'ordinary message in the same merge');
      f.enqueue(second);
    }
    await f.service.drain();
    const target = queuedTarget(f);
    const change: PiQueueChange =
      kind === 'replace' ? { kind, target, text: 'edited with the original image' } : { kind, target };
    await f.sessions.editTrackedQueue(f.threadId, change, f.service.queueEditor());
    const links = () =>
      f.storage.database.db.prepare('SELECT * FROM work_queue_predecessors ORDER BY ordinal').all() as {
        predecessor_request_id: string;
        replacement_request_id: string;
        ordinal: number;
      }[];
    const replacementId = links()[0]!.replacement_request_id;
    const predecessors = kind === 'merge' ? [first, second] : [first];
    expect(links()).toEqual(
      predecessors.map((input, index) => ({
        predecessor_request_id: input.requestId,
        replacement_request_id: replacementId,
        ordinal: index,
      })),
    );
    for (const input of predecessors)
      expect(f.service.status(input.requestId, input.threadRef)).toMatchObject({
        delivery: { status: 'failed', reason: 'SUPERSEDED', retry: 'notNeeded' },
      });
    const text =
      change.kind === 'replace'
        ? change.text
        : 'ordinary message in the same merge\n\nsuperseded first\n\nsuperseded second';
    expect(f.storage.repository.prepared(replacementId)).toMatchObject({ artifact: { text, images: [image] } });
    await vi.waitFor(() => expect(f.sessions.queue(f.threadId).tracked?.entries[0]?.requestId).toBe(replacementId));
    release();
    await busy;
    expect(
      f
        .entries()
        .filter((entry) => entry.message?.role === 'user')
        .map((entry) => entry.message.content[0].text),
    ).toEqual(['hold the active offline reply', text]);
    await f.close();
    f.storage.open();
    expect(links()).toHaveLength(predecessors.length);
    expect(f.storage.repository.status(replacementId, first.threadRef)).toMatchObject({
      delivery: { status: 'visible' },
    });
    expect(
      f.storage.database.db
        .prepare('SELECT count(*) AS count FROM work_delivery_attempts WHERE request_id = ?')
        .get(replacementId),
    ).toEqual({ count: 1 });
  } finally {
    release();
    await busy;
  }
});

it.each(['preview', 'append'] as const)('conflicts while the real SDK holds a tracked object at %s', async (heldAt) => {
  const eventName = `t19-held-object-${randomUUID()}`;
  const f = await host(`import process from 'node:process';
    export default function (pi) {
      let held = false;
      const matches = (message) => message.role === 'user' && message.content[0]?.text === 'held tracked input';
      const hold = async () => {
        if (held) return;
        held = true;
        await new Promise(resolve => process.emit('${eventName}', resolve));
      };
      ${
        heldAt === 'preview'
          ? "pi.on('turn_end', async ({ context }) => { if (context.pendingMessages.some(matches)) await hold(); });"
          : "pi.on('message_end', async ({ message }) => { if (matches(message)) await hold(); });"
      }
    }`);
  const { release, busy } = await holdOfflineReply(f);
  let releaseHeld: () => void = () => undefined;
  const listening = (resume: () => void) => {
    releaseHeld = resume;
    arrived.resolve();
  };
  const arrived = latch();
  process.once(eventName, listening);
  try {
    const input = f.intent('held tracked input', { options: { delivery: 'followUp' } });
    f.enqueue(input);
    await f.service.drain();
    const target = queuedTarget(f);
    const prior = f.attempt(input);
    release();
    await arrived.promise;
    const agent = f.sessions['lifecycle'].get(f.threadId).session.agent;
    expect(agent['followUpQueue']['messages']).toHaveLength(heldAt === 'preview' ? 1 : 0);
    await expect(
      f.sessions.editTrackedQueue(f.threadId, { kind: 'remove', target }, f.service.queueEditor()),
    ).rejects.toThrow('queue changed');
    expect(f.attempt(input)).toEqual(prior);
    releaseHeld();
    await busy;
    expect(f.status(input)).toBe('visible');
  } finally {
    process.off(eventName, listening);
    release();
    releaseHeld();
    await busy;
  }
});

it('does not mutate an identical accepted row when a second SDK input is held before enqueue', async () => {
  const eventName = `t19-held-input-${randomUUID()}`;
  const f = await host(`import process from 'node:process';
    export default function (pi) {
      let matching = 0;
      pi.on('input', async ({ text }) => {
        if (text === 'same held input' && ++matching === 2)
          await new Promise(resolve => process.emit('${eventName}', resolve));
        return { action: 'continue' };
      });
    }`);
  const { release, busy } = await holdOfflineReply(f);
  const held = latch();
  let releaseInput: () => void = () => undefined;
  const listening = (resume: () => void) => {
    releaseInput = resume;
    held.resolve();
  };
  process.once(eventName, listening);
  let drain: Promise<void> | undefined;
  try {
    const first = f.intent('same held input', { options: { delivery: 'followUp' } });
    const second = f.intent(first.text, { options: first.options });
    f.enqueue(first);
    await f.service.drain();
    const firstTarget = queuedTarget(f);
    f.enqueue(second);
    drain = f.service.drain();
    await held.promise;
    const row = f.storage.database.db
      .prepare('SELECT queue_entry_id FROM work_deliveries WHERE request_id = ?')
      .get(second.requestId) as { queue_entry_id: string };
    const target = { ...firstTarget, queueEntryId: row.queue_entry_id };
    expect(f.attempt(second)?.state).toBe('invoking');
    await expect(
      f.sessions.editTrackedQueue(f.threadId, { kind: 'remove', target }, f.service.queueEditor()),
    ).rejects.toThrow('queue changed');
    expect(queuedTarget(f)).toEqual(firstTarget);
    expect(f.attempt(first)?.state).toBe('sdkAccepted');
    releaseInput();
    await drain;
    release();
    await busy;
    expect([f.status(first), f.status(second)]).toEqual(['visible', 'visible']);
  } finally {
    process.off(eventName, listening);
    releaseInput();
    release();
    await drain;
    await busy;
  }
});

it('denies a retained exclusion callback after the queue edit returns and the SDK session retires', async () => {
  const f = await host();
  const { release, busy } = await holdOfflineReply(f);
  try {
    const input = f.intent('accepted before old callback', { options: { delivery: 'followUp' } });
    f.enqueue(input);
    await f.service.drain();
    const target = queuedTarget(f);
    let oldExclude: (() => void) | undefined;
    await expect(
      f.sessions.editTrackedQueue(
        f.threadId,
        { kind: 'remove', target },
        {
          ...f.service.queueEditor(),
          commit: (_identities, _replacement, exclude) => {
            oldExclude = exclude;
          },
        },
      ),
    ).rejects.toThrow('queue changed');
    expect(f.attempt(input)?.state).toBe('sdkAccepted');
    release();
    await busy;
    f.sessions.dispose(f.threadId);
    expect(oldExclude).toBeDefined();
    expect(() => oldExclude?.()).toThrow('queue changed');
    expect(f.status(input)).toBe('visible');
  } finally {
    release();
    await busy;
  }
});

it.each(['callback failure', 'witness split', 'after commit'] as const)(
  'preserves durable exclusion semantics after %s',
  async (failure) => {
    const f = await host();
    const { release, busy } = await holdOfflineReply(f);
    try {
      const ordinary = 'ordinary input ahead of the interrupted edit';
      await f.sessions.followUp(f.threadId, ordinary);
      const input = f.intent('old intent before interrupted edit', { options: { delivery: 'followUp' } });
      f.enqueue(input);
      await f.service.drain();
      const target = queuedTarget(f);
      const agent = f.sessions['lifecycle'].get(f.threadId).session.agent;
      const [ordinaryObject, object] = agent['followUpQueue']['messages'];
      const repository = f.storage.repository;
      const transaction = repository.editAcceptedQueue.bind(repository);
      if (failure === 'witness split') {
        const advance = f.storage.continuity.advance.bind(f.storage.continuity);
        vi.spyOn(f.storage.continuity, 'advance').mockImplementationOnce((connection) => {
          advance(connection);
          throw new Error(failure);
        });
      } else {
        vi.spyOn(repository, 'editAcceptedQueue').mockImplementationOnce((claims, artifact, exclude) => {
          transaction(claims, artifact, () => {
            exclude();
            if (failure === 'callback failure') throw new Error(failure);
          });
          throw new Error(failure);
        });
      }
      const events: string[][] = [];
      const unsubscribe = f.sessions.subscribe(f.threadId, (event) => {
        if (event.type === 'queue_update') events.push([...event.followUp]);
      });
      try {
        await expect(
          f.sessions.editTrackedQueue(
            f.threadId,
            { kind: 'replace', target, text: 'new replacement after interrupted edit' },
            f.service.queueEditor(),
          ),
        ).rejects.toThrow(failure);
        expect(events).toHaveLength(0);
      } finally {
        unsubscribe();
      }
      const links = f.storage.database.db.prepare('SELECT * FROM work_queue_predecessors').all();
      let afterLegacy;
      if (failure === 'callback failure') {
        expect(agent['followUpQueue']['messages'][0]).toBe(ordinaryObject);
        expect(agent['followUpQueue']['messages'][1]).toBe(object);
        expect(f.sessions.queue(f.threadId).followUp).toEqual([ordinary, input.text]);
        expect(f.attempt(input)?.state).toBe('sdkAccepted');
        expect(links).toHaveLength(0);
      } else {
        expect(agent['followUpQueue']['messages']).toHaveLength(1);
        expect(agent['followUpQueue']['messages'][0]).toBe(ordinaryObject);
        const fresh = f.sessions.queue(f.threadId);
        expect(fresh.followUp).toEqual([ordinary]);
        afterLegacy = await f.sessions.removeQueued(f.threadId, {
          kind: 'followUp',
          index: 0,
          text: fresh.followUp[0],
        });
        if (failure === 'witness split') {
          expect(f.attempt(input)?.state).toBe('sdkAccepted');
          expect(links).toHaveLength(0);
          expect(() => f.service.status(input.requestId, input.threadRef)).toThrow('REGISTER_UNAVAILABLE');
        } else {
          expect(f.attempt(input)?.state).toBe('closed');
          expect(links).toHaveLength(1);
          expect(repository.queued()).toMatchObject([{ text: 'new replacement after interrupted edit' }]);
          await f.service.drain();
        }
      }
      release();
      await busy;
      const userTexts = f
        .entries()
        .filter((entry) => entry.message?.role === 'user')
        .map((entry) => entry.message.content[0].text);
      expect(userTexts.slice(1)).toEqual(
        failure === 'callback failure'
          ? [ordinary, input.text]
          : failure === 'after commit'
            ? ['new replacement after interrupted edit']
            : [],
      );
      if (afterLegacy) expect(afterLegacy.followUp).toEqual([]);
    } finally {
      release();
      await busy;
    }
  },
);

it('keeps the accepted SDK object and queue mirror when the host acceptance write fails', async () => {
  const f = await host();
  const started = latch();
  const release = latch();
  offline.answer.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
  });
  const busy = f.agui.runHeadless(f.threadId, 'busy before receipt write', { cwd: f.project });
  await started.promise;
  const input = f.intent('persist after acceptance write failure');
  vi.spyOn(f.storage.repository, 'sdkAccepted').mockImplementationOnce(() => {
    throw new Error('Acceptance write failed.');
  });
  try {
    f.enqueue(input);
    await expect(f.service.drain()).rejects.toThrow('Acceptance write failed.');
    expect(f.attempt(input)).toMatchObject({ state: 'invoking', proof_json: null });
    expect(f.sessions.queue(f.threadId)).toEqual({ steering: [input.text], followUp: [], editingBlocked: true });
    await expect(f.sessions.clearQueued(f.threadId)).rejects.toThrow('queue changed');
    release.resolve();
    await busy;
    expect(f.status(input)).toBe('visible');
    expect(JSON.parse(f.attempt(input)!.proof_json!).messageId).toBe(
      f.entries().find((entry) => entry.message?.content?.[0]?.text === input.text).id,
    );
  } finally {
    release.resolve();
    await busy;
  }
});

it('publishes blocked editing for a tracked SDK queue that exceeds the metadata bound', async () => {
  const f = await host();
  const { release, busy } = await holdOfflineReply(f);
  const announced: Array<true | undefined> = [];
  const unsubscribe = f.sessions.subscribe(f.threadId, (event) => {
    if (event.type === 'queue_update' && event.followUp.length) announced.push(event.editingBlocked);
  });
  try {
    const input = f.intent('x'.repeat(128 * 1024), { options: { delivery: 'followUp' } });
    f.enqueue(input);
    await f.service.drain();
    expect(f.attempt(input)?.state).toBe('sdkAccepted');
    const snapshot = f.sessions.queue(f.threadId);
    expect(snapshot.followUp[0]).toHaveLength(input.text.length);
    expect(snapshot.editingBlocked).toBe(true);
    expect(announced).toEqual([true]);
    expect(snapshot.tracked).toBeUndefined();
    await expect(f.sessions.clearQueued(f.threadId)).rejects.toThrow('queue changed');
  } finally {
    unsubscribe();
    release();
    await busy;
  }
});

it('blocks a legacy rebuild after an edit until it can read exact SDK inputs again', async () => {
  const f = await host();
  const { release, busy } = await holdOfflineReply(f);
  try {
    const ordinary = 'ordinary input kept during tracked cancellation';
    await f.sessions.followUp(f.threadId, ordinary);
    const tracked = f.intent('tracked input to cancel', { options: { delivery: 'followUp' } });
    f.enqueue(tracked);
    await f.service.drain();
    const target = queuedTarget(f);
    const thread = f.sessions['lifecycle'].get(f.threadId);
    const exactInputs = vi.spyOn(thread.workSdk!, 'queueInputs').mockReturnValue(undefined);
    const positional = { kind: 'followUp' as const, index: 0, text: ordinary };
    try {
      await f.sessions.editTrackedQueue(f.threadId, { kind: 'remove', target }, f.service.queueEditor());
      expect(f.sessions.queue(f.threadId)).toMatchObject({ followUp: [ordinary], editingBlocked: true });
      await expect(f.sessions.removeQueued(f.threadId, positional)).rejects.toThrow('queue changed');
      expect(thread.session.agent['followUpQueue']['messages']).toHaveLength(1);
    } finally {
      exactInputs.mockRestore();
    }
    expect(f.sessions.queue(f.threadId)).toEqual({ steering: [], followUp: [ordinary] });
    await f.sessions.removeQueued(f.threadId, positional);
    release();
    await busy;
    expect(f.attempt(tracked)?.state).toBe('closed');
    expect(f.entries().filter((entry) => entry.message?.role === 'user')).toHaveLength(1);
  } finally {
    release();
    await busy;
  }
});

it('cannot certify safe cancellation after an interrupted SDK input already entered', async () => {
  const f = await host(`export default function (pi) {
    pi.on('input', async (_event, ctx) => {
      await ctx.ui.confirm('Still in SDK input', 'fixture');
      return { action: 'continue' };
    });
  }`);
  const input = f.intent('may already have acted');
  f.enqueue(input);
  const drain = f.service.drain().catch((error: Error) => error);
  await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1));
  await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId, true)).toHaveLength(0));
  const prompt = f.sessions.whenPromptDone(f.threadId);
  const [dialog] = f.sessions.pendingDialogs(f.threadId);
  await expect(f.service.cancelBeforeSdk(input.requestId, input.threadRef)).rejects.toThrow('UNSAFE_ATTEMPT');
  await drain;
  f.sessions.answerDialog(f.threadId, dialog.id, { status: 'resolved', confirmed: true });
  await prompt?.catch(() => undefined);
  expect(f.status(input)).toBe('unknown');
  expect(f.attempt(input)).toMatchObject({ state: 'invoking', proof_json: null });
  expect(offline.answer).not.toHaveBeenCalled();
});

it('leaves a claimed attempt unknown when the loaded session cannot supply the attested hook shape', async () => {
  const f = await host();
  const pi = await loadPi();
  vi.spyOn(pi.SessionManager.prototype, 'isPersisted').mockReturnValue(false);
  const input = f.intent('blocked shape');
  f.enqueue(input);
  await expect(f.service.drain()).rejects.toThrow('does not support tracked delivery');
  expect(f.attempt(input)).toMatchObject({ state: 'claimed', proof_json: null });
  expect(f.status(input)).toBe('unknown');
  expect(offline.answer).not.toHaveBeenCalled();
  expect(await f.agui.runHeadless(f.threadId, 'ordinary path', { cwd: f.project })).toEqual({ status: 'finished' });
  expect(offline.answer).toHaveBeenCalledTimes(1);
});

it('lets parent shutdown leave a held legacy edit to its imported SDK module', async () => {
  const f = await host(`export default function (pi) {
    pi.on('input', async (event, ctx) => {
      if (event.source === 'extension' && event.text === 'legacy retained') {
        await ctx.ui.confirm('Legacy edit holds the queue', 'fixture');
      }
      return { action: 'continue' };
    });
  }`);
  const started = latch();
  const release = latch();
  offline.answer.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
  });
  await f.sessions.open(f.threadId, { cwd: f.project });
  // An independent SDK turn has no active PiAgentRunner subscription to cancel the dialog early.
  const busy = f.sessions.prompt(f.threadId, 'independent busy fixture').catch(() => undefined);
  await started.promise;
  await f.sessions.steer(f.threadId, 'legacy retained');
  await f.sessions.followUp(f.threadId, 'legacy promoted');
  const edit = f.sessions
    .promoteQueued(f.threadId, {
      kind: 'followUp',
      index: 0,
      text: 'legacy promoted',
    })
    .catch(() => undefined);
  const input = f.intent('tracked after held legacy edit');
  await vi.waitFor(() => expect(f.sessions.pendingDialogs(f.threadId)).toHaveLength(1));
  f.enqueue(input);
  const drain = f.service.drain().catch(() => undefined);
  await vi.waitFor(() => expect(f.attempt(input)?.state).toBe('claimed'));
  const closing = f.close();
  let closed = false;
  void closing.then(() => {
    closed = true;
  });
  try {
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 700, interval: 30 });
    expect(f.storage.database.db.open).toBe(false);
  } finally {
    // Make the red test terminate even when the imported PiModule cannot get to its hook.
    for (const dialog of f.sessions.pendingDialogs(f.threadId)) {
      f.sessions.answerDialog(f.threadId, dialog.id, { status: 'cancelled' });
    }
    release.resolve();
    await Promise.allSettled([busy, edit, drain, closing]);
  }
  f.storage.open();
  try {
    expect(f.attempt(input)).toMatchObject({ state: 'claimed', proof_json: null });
    f.storage.repository.recover();
    expect(f.storage.repository.status(input.requestId, input.threadRef)).toMatchObject({
      delivery: { status: 'unknown' },
    });
  } finally {
    f.storage.close();
  }
  expect(offline.answer).toHaveBeenCalledTimes(1);
});
