import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventType } from '@ag-ui/core';
import { Observable, Subject, firstValueFrom, toArray } from 'rxjs';
import { expect, it, vi } from 'vitest';
import { DatabaseService } from '../db/database.service';
import { EventLogRepository } from '../db/event-log.repository';
import { ThreadsRepository } from '../db/threads.repository';
import { VoiceWorkEventsRepository } from '../db/voice-work-events.repository';
import { AguiService } from './agui.service';
import { PiAgentRunner } from './pi-agent-runner';

function fakeSessions(dialogs: unknown[] = []) {
  return {
    onTreeChanged: () => () => undefined,
    onTurnStarted: () => () => undefined,
    onUnattachedUiEvent: () => () => undefined,
    pendingDialogs: () => dialogs,
    openTree: () => undefined,
    has: () => false,
    branch: () => {
      throw new Error('closed');
    },
  };
}

it.each(['completed', 'inputNeeded'] as const)(
  'returns %s from the real runner to the original Voice chat after journal commit',
  async (status) => {
    const dir = mkdtempSync(join(tmpdir(), 'pk-work-feedback-'));
    const database = await DatabaseService.create({ dataDir: dir });
    const log = new EventLogRepository(database),
      rows = new ThreadsRepository(database);
    const threadRef = { instanceId: randomUUID(), threadId: 'original-work' };
    const voiceRef = { instanceId: threadRef.instanceId, voiceChatId: randomUUID() };
    const requestId = randomUUID();
    const dialogs =
      status === 'inputNeeded'
        ? [{ id: 'question', request: { tool: 'ask_user', method: 'input', title: 'Continue?' } }]
        : [];
    const sessions = fakeSessions(dialogs);
    const runner = new PiAgentRunner(log, rows, sessions as never);
    try {
      await runner.onModuleInit();
      await database.db
        .prepare('INSERT INTO work_delivery_observations VALUES (?, ?, ?, ?, ?, ?)')
        .run(
          requestId,
          '{}',
          'actor',
          'voice',
          JSON.stringify({ authority: { session: { voiceChatRef: voiceRef } } }),
          '{}',
        );
      const deliveries = {
        readVoiceSender: async (source: unknown, id: string, guard: (scope: unknown) => unknown) => {
          expect(source).toEqual(voiceRef);
          expect(id).toBe(requestId);
          await guard({ actor: 'actor', requestId, threadRef });
          return true;
        },
      };
      const journal = new VoiceWorkEventsRepository(
        database,
        deliveries as never,
        { extraPatterns: () => [] } as never,
      );
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const originalAppend = journal.append.bind(journal);
      vi.spyOn(journal, 'append').mockImplementation(async (result) => {
        await barrier;
        return originalAppend(result);
      });
      let observe!: (event: unknown) => void;
      const agent = {
        observeSessionEvents: (callback: typeof observe) => {
          observe = callback;
        },
        run: (input: { threadId: string; runId: string }) =>
          new Observable((subscriber) => {
            subscriber.next({ type: EventType.RUN_STARTED, ...input });
            observe({ type: 'message_end', message: { role: 'user', content: 'assignment' } });
            observe({
              type: 'message_end',
              message: { role: 'assistant', content: [{ type: 'text', text: 'Saved outcome' }] },
            });
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
              outcome:
                status === 'completed' ? { type: 'success' } : { type: 'interrupt', interrupts: [{ id: 'question' }] },
            });
            subscriber.complete();
          }),
      };
      const results = new Subject();
      const published = vi.fn();
      results.subscribe(published);
      // Exercise the service method with the actual runner and journal, keeping transport setup out of this fixture.
      const service = Object.create(AguiService.prototype) as AguiService;
      Object.assign(service, {
        runner,
        sessions,
        agent: {
          cloneForWork: (work: { began(): void; accepted(value: string): void }) => {
            const run = agent.run;
            return {
              ...agent,
              run: (input: never) => {
                work.began();
                work.accepted('submitted');
                return run(input);
              },
            };
          },
        },
        observers: new Map(),
        trackedQuestions: new Map(),
        trackedWorkResults: results,
        workEvents: journal,
        logger: { error: vi.fn() },
      });
      await service.runTrackedWork({
        intake: {
          requestId,
          threadRef,
          text: 'assignment',
          options: { delivery: 'steer' },
          images: [],
          fileRefs: [],
          chips: [],
        },
        signal: new AbortController().signal,
        accepted: vi.fn(),
      } as never);
      await vi.waitFor(() => expect(journal.append).toHaveBeenCalledOnce());
      expect(published).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(published).toHaveBeenCalledOnce());
      expect(published.mock.calls[0][0]).toMatchObject({ requestId, threadRef, status });
      const access = {
        source: voiceRef,
        assertCurrent: async () => undefined,
        canReadTarget: async () => true,
        assertAccess: async () => true as const,
      };
      const original = await journal.list(access);
      expect(original).toHaveLength(1);
      expect(await journal.list({ ...access, source: { ...voiceRef, voiceChatId: randomUUID() } })).toEqual([]);
      if (status === 'inputNeeded')
        expect(await journal.question(access, original[0].questions[0].questionId)).toMatchObject({
          requestId,
          threadRef,
          interruptId: 'question',
        });
    } finally {
      await runner.onModuleDestroy();
      await database.onApplicationShutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('aborts interrupted ordinary Work on restart, keeps saved history and reconnects without running an agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-work-restart-'));
  const database = await DatabaseService.create({ dataDir: dir });
  const log = new EventLogRepository(database),
    rows = new ThreadsRepository(database);
  const path = join(dir, 'saved.jsonl');
  const saved = '{"type":"session","id":"work"}\n';
  writeFileSync(path, saved);
  await rows.insertDraft({ id: 'work', cwd: dir, sessionPath: path });
  await log.beginRun('work', 'interrupted');
  await log.append('work', 'interrupted', {
    type: EventType.RUN_STARTED,
    threadId: 'work',
    runId: 'interrupted',
  } as never);
  const sessions = fakeSessions(),
    runner = new PiAgentRunner(log, rows, sessions as never);
  const agent = { run: vi.fn() };
  try {
    await runner.onModuleInit();
    expect(await log.lastRun('work')).toMatchObject({ status: 'aborted' });
    expect(readFileSync(path, 'utf8')).toBe(saved);
    await firstValueFrom(runner.connect({ threadId: 'work', agent } as never).pipe(toArray()));
    expect(agent.run).not.toHaveBeenCalled();
    expect((await log.read('work')).at(-1)?.event).toMatchObject({ code: 'aborted' });
  } finally {
    await runner.onModuleDestroy();
    await database.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
