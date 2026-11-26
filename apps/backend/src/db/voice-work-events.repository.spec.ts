import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { TrackedWorkResult, TrackedWorkRunRef } from '../agui/tracked-work-result';
import type { RedactionService } from './redaction.service';
import { workDeliveryFixture } from './work-deliveries.fixture';
import { WorkDeliveryRejected } from './work-deliveries.schema';
import { VoiceWorkEventsRepository, type VoiceWorkEventAccess } from './voice-work-events.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';
import { VoiceHistoryRepository } from './voice-history.repository';
import { VoiceConversationReceiptRepository } from './voice-conversation-receipt.repository';
import { VoiceSessionRepository } from './voice-session.repository';

async function fixture() {
  const storage = await workDeliveryFixture();
  const voice = await storage.voice();
  await storage.repository.receiveAndQueue(storage.envelope, {
    actor: voice.sender.original.callerId,
    sender: voice.sender,
    assertAccess: () => true,
  });
  const redaction = { extraPatterns: () => [] } as unknown as RedactionService;
  const open = () => new VoiceWorkEventsRepository(storage.database, storage.repository, redaction);
  const access: VoiceWorkEventAccess = {
    source: voice.ref,
    origin: voice.sender.authority.session,
    assertCurrent: () => undefined,
    canReadTarget: () => true,
    assertAccess: (scope) => {
      expect(scope.requestId).toBe(storage.envelope.requestId);
      expect(scope.threadRef).toEqual(storage.envelope.threadRef);
      return true;
    },
  };
  const result: TrackedWorkResult = {
    requestId: storage.envelope.requestId,
    runId: randomUUID(),
    threadRef: storage.envelope.threadRef,
    status: 'completed',
    summary: 'The requested check finished.',
  };
  return { storage, voice, open, access, result, journal: open() };
}

describe('voice work event journal', () => {
  it('finds an older active question beyond 64 newer completions and fences only actual pending questions', async () => {
    const f = await fixture();
    const interruptId = randomUUID();
    const old = await f.journal.append({
      ...f.result,
      status: 'inputNeeded',
      questions: [{ interruptId, text: 'Still waiting?', answer: { type: 'text' } }],
    });
    for (let index = 0; index < 5; index++) {
      await f.journal.append({
        ...f.result,
        runId: randomUUID(),
        status: 'inputNeeded',
        questions: [{ interruptId: randomUUID(), text: 'Already answered', answer: { type: 'text' } }],
      });
    }
    const later = { ...f.storage.envelope, requestId: randomUUID() };
    await f.storage.repository.receiveAndQueue(later, {
      actor: f.voice.sender.original.callerId,
      sender: f.voice.sender,
      assertAccess: () => true,
    });
    for (let index = 0; index < 64; index++) {
      await f.journal.append({ ...f.result, requestId: later.requestId, runId: randomUUID() });
    }
    const access = { ...f.access, assertAccess: (): true => true };
    expect((await f.journal.list(access, { limit: 64 })).some(({ eventId }) => eventId === old.eventId)).toBe(false);
    const fenced = vi.spyOn(f.storage.repository, 'readVoiceSender');
    const pending = vi.fn((ref: TrackedWorkRunRef, id: string) => ref.runId === f.result.runId && id === interruptId);
    const candidates = await f.journal.activeQuestions(access, pending);
    expect(candidates).toEqual([
      {
        requestId: f.result.requestId,
        runId: f.result.runId,
        threadRef: f.result.threadRef,
        questionId: old.questions[0].questionId,
        interruptId,
        text: 'Still waiting?',
        answer: { type: 'text' },
      },
    ]);
    expect(pending).toHaveBeenCalledTimes(6);
    expect(fenced).toHaveBeenCalledTimes(1);
    expect((await f.journal.list(access, { pendingOnly: true, limit: 1 }))[0].eventId).toBe(old.eventId);
  });

  it('caps active question candidates at 13 and checks global source authority before liveness', async () => {
    const f = await fixture();
    for (let index = 0; index < 15; index++) {
      await f.journal.append({
        ...f.result,
        runId: randomUUID(),
        status: 'inputNeeded',
        questions: [{ interruptId: randomUUID(), text: 'Choose', answer: { type: 'text' } }],
      });
    }
    const fenced = vi.spyOn(f.storage.repository, 'readVoiceSender');
    expect(await f.journal.activeQuestions(f.access, () => true)).toHaveLength(13);
    expect(fenced).toHaveBeenCalledTimes(13);
    const pending = vi.fn(() => true);
    await expect(
      async () =>
        await f.journal.activeQuestions(
          {
            ...f.access,
            assertCurrent: () => {
              throw new Error('Revoked');
            },
          },
          pending,
        ),
    ).rejects.toThrow('Revoked');
    expect(pending).not.toHaveBeenCalled();
  });

  it('skips an inaccessible old target without poisoning a later valid event', async () => {
    const f = await fixture();
    const old = await f.journal.append({
      ...f.result,
      status: 'inputNeeded',
      questions: [{ interruptId: randomUUID(), text: 'Old question?', answer: { type: 'text' } }],
    });
    const input = {
      ...f.storage.envelope,
      requestId: randomUUID(),
      threadRef: { ...f.storage.envelope.threadRef, threadId: 'new-work' },
    };
    await f.storage.repository.receiveAndQueue(input, {
      actor: f.voice.sender.original.callerId,
      sender: f.voice.sender,
      assertAccess: () => true,
    });
    const valid = await f.journal.append({ ...f.result, requestId: input.requestId, threadRef: input.threadRef });
    const access: VoiceWorkEventAccess = {
      ...f.access,
      canReadTarget: (target) => target.threadId !== f.result.threadRef.threadId,
      assertAccess: (scope) => {
        expect(scope.requestId).toBe(input.requestId);
        expect(scope.threadRef).toEqual(input.threadRef);
        return true;
      },
    };
    expect((await f.journal.list(access, { pendingOnly: true })).map(({ eventId }) => eventId)).toEqual([
      valid.eventId,
    ]);
    expect(await f.journal.question(access, old.questions[0].questionId)).toBeUndefined();
    expect(await f.journal.accept(access, old.eventId)).toBe(false);
    await expect(
      async () =>
        await f.journal.list({
          ...access,
          assertCurrent: () => {
            throw new Error('Source owner revoked');
          },
        }),
    ).rejects.toThrow('Source owner revoked');
  });

  it('commits a real outcome without a voice runtime and retains identity and quiet decisions after reopen', async () => {
    const f = await fixture();
    const event = await f.journal.append(f.result);
    expect(await f.journal.append(f.result)).toMatchObject({ eventId: event.eventId, sequence: event.sequence });
    expect(await f.journal.list(f.access, { pendingOnly: true })).toHaveLength(1);
    expect(await f.journal.accept(f.access, event.eventId)).toBe(true);
    // Profile acceptance alone must not lose an event if that process exits
    // before its model decision reaches the durable host.
    expect(await f.journal.list(f.access, { pendingOnly: true })).toHaveLength(1);
    expect(await f.journal.decide(f.access, event.eventId, { relevance: 'quiet' })).toBe(true);
    expect(await f.journal.decide(f.access, event.eventId, { relevance: 'important', speech: 'different' })).toBe(
      false,
    );
    expect(await f.journal.accept(f.access, event.eventId)).toBe(true);
    expect(await f.journal.accept(f.access, event.eventId)).toBe(true);
    expect(await f.journal.list(f.access, { pendingOnly: true })).toHaveLength(1);
    expect(await f.journal.presented(f.access, event.eventId)).toBe(true);
    await f.storage.reopen();
    const reopened = f.open();
    expect(await reopened.list(f.access, { pendingOnly: true })).toEqual([]);
    expect(await reopened.list(f.access)).toEqual([
      {
        ...event,
        accepted: true,
        presented: true,
        decision: { relevance: 'quiet' },
      },
    ]);
    const next = await reopened.append({
      ...f.result,
      runId: randomUUID(),
      status: 'failed',
      summary: 'Check failed.',
    });
    expect(next.sequence).toBeGreaterThan(event.sequence);
    expect(await reopened.list(f.access, { afterSequence: event.sequence })).toMatchObject([{ eventId: next.eventId }]);
  });

  it.each(['quiet', 'important'] as const)(
    'replays a decided %s event after loss until provider presentation is recorded',
    async (relevance) => {
      const f = await fixture();
      const event = await f.journal.append(f.result);
      const decision = relevance === 'quiet' ? { relevance } : { relevance, speech: 'Build is ready.' };
      expect(await f.journal.presented(f.access, event.eventId)).toBe(false);
      expect(
        await f.storage.database.db.prepare('SELECT COUNT(*) AS total FROM voice_work_event_receipts').get(),
      ).toEqual({
        total: 0,
      });
      await f.journal.accept(f.access, event.eventId);
      await f.journal.decide(f.access, event.eventId, decision);
      await f.storage.reopen();
      const guard = new VoiceSessionWriteGuard(f.storage.database, { now: () => Date.now() });
      const history = new VoiceHistoryRepository(f.storage.database, guard);
      const receipts = new VoiceConversationReceiptRepository(f.storage.database, guard, history);
      const sessions = new VoiceSessionRepository(f.storage.database, guard, receipts);
      await sessions.recover();
      const started = await sessions.start({
        voiceChatRef: f.voice.ref,
        startId: randomUUID(),
        surfaceId: 'resumed-surface',
      });
      expect(started.kind).toBe('assigned');
      if (started.kind !== 'assigned') throw new Error('Expected a renewed owner');
      const current = await sessions.binding(started.status.session);
      await sessions.ready(current);
      expect(current.session.generation).toBeGreaterThan(f.access.origin!.generation);
      const renewed: VoiceWorkEventAccess = {
        ...f.access,
        origin: undefined,
        assertCurrent: async () => await sessions.assertCurrent(current),
      };
      const journal = f.open();
      expect(await journal.list(renewed, { pendingOnly: true })).toMatchObject([
        {
          eventId: event.eventId,
          accepted: true,
          presented: false,
          decision,
        },
      ]);
      expect(await journal.presented(renewed, event.eventId)).toBe(true);
      expect(await journal.presented(renewed, event.eventId)).toBe(true);
      expect(await journal.list(renewed, { pendingOnly: true })).toEqual([]);
      expect(await journal.list(renewed)).toMatchObject([{ eventId: event.eventId, presented: true, decision }]);
    },
  );

  it('upgrades existing accepted decisions without treating them as presented', async () => {
    const f = await fixture();
    const event = await f.journal.append(f.result);
    await f.journal.accept(f.access, event.eventId);
    await f.journal.decide(f.access, event.eventId, { relevance: 'quiet' });
    // Simulate the previous deployed table shape, retaining its committed rows.
    await f.storage.database.db.exec(
      "ALTER TABLE voice_work_event_receipts DROP COLUMN presented_at; DELETE FROM schema_migrations WHERE name = '0019_voice_work_event_presentation.sql'",
    );
    await f.storage.reopen();
    expect(await f.open().list(f.access, { pendingOnly: true })).toMatchObject([
      {
        eventId: event.eventId,
        accepted: true,
        presented: false,
        decision: { relevance: 'quiet' },
      },
    ]);
  });

  it('requires sender, session and synchronous current target authority on reads, decisions and acknowledgements', async () => {
    const f = await fixture();
    const event = await f.journal.append(f.result);
    const other = await f.storage.voice();
    const unrelated = { ...f.access, source: other.ref };
    expect(await f.journal.list(unrelated)).toEqual([]);
    expect(await f.journal.accept(unrelated, event.eventId)).toBe(false);
    expect(await f.journal.presented(unrelated, event.eventId)).toBe(false);
    expect(await f.journal.presented(f.access, randomUUID())).toBe(false);
    expect(await f.journal.decide(unrelated, event.eventId, { relevance: 'important', speech: 'wrong owner' })).toBe(
      false,
    );
    const stale = { ...f.access, origin: { ...f.access.origin!, generation: f.access.origin!.generation + 1 } };
    expect(await f.journal.list(stale)).toEqual([]);
    const denied = {
      ...f.access,
      assertAccess: () => {
        throw new Error('Target no longer visible');
      },
    };
    await expect(async () => await f.journal.list(denied)).rejects.toThrow();
    await expect(async () => await f.journal.accept(denied, event.eventId)).rejects.toThrow();
    await expect(async () => await f.journal.decide(denied, event.eventId, { relevance: 'quiet' })).rejects.toThrow();
    expect(await f.journal.list(f.access, { pendingOnly: true })).toHaveLength(1);
    // A resumed voice thread must provide a renewed owner guard even when it
    // deliberately omits the retired originating session filter.
    expect(await f.journal.list({ ...f.access, origin: undefined })).toHaveLength(1);
  });

  it('keeps opaque question mappings bound to the exact asking request, run and interrupt', async () => {
    const f = await fixture();
    const result: TrackedWorkResult = {
      ...f.result,
      status: 'inputNeeded',
      questions: [
        { interruptId: randomUUID(), text: 'Which target?', answer: { type: 'select', options: ['A', 'B'] } },
      ],
    };
    const event = await f.journal.append(result);
    const questionId = event.questions[0].questionId;
    expect((await f.journal.append(result)).questions[0].questionId).toBe(questionId);
    await f.storage.reopen();
    const reopened = f.open();
    expect(await reopened.question(f.access, questionId)).toEqual({
      requestId: result.requestId,
      threadRef: result.threadRef,
      runId: result.runId,
      ...result.questions[0],
    });
    expect(await reopened.question({ ...f.access, source: (await f.storage.voice()).ref }, questionId)).toBeUndefined();
    expect(await reopened.question(f.access, randomUUID())).toBeUndefined();
  });

  it('redacts retained and returned text, bounds summaries, and omits unsafe select options', async () => {
    const f = await fixture();
    const secret = 'sk-' + 'a'.repeat(40);
    const event = await f.journal.append({ ...f.result, summary: secret + '🙂'.repeat(2000) });
    expect(JSON.stringify(event)).not.toContain(secret);
    expect(Buffer.byteLength(JSON.stringify(event.result))).toBeLessThan(32 * 1024);
    expect(event.result.status !== 'inputNeeded' && event.result.summary.length).toBeLessThanOrEqual(500);
    await f.journal.decide(f.access, event.eventId, { relevance: 'important', speech: secret });
    expect(JSON.stringify(await f.journal.list(f.access))).not.toContain(secret);
    const questionEvent = await f.journal.append({
      ...f.result,
      runId: randomUUID(),
      status: 'inputNeeded',
      questions: [{ interruptId: randomUUID(), text: 'Choose', answer: { type: 'select', options: [secret] } }],
    });
    expect(questionEvent.questions).toEqual([]);
    expect(questionEvent.result).toMatchObject({ questions: [] });
    expect(
      JSON.stringify(
        await f.storage.database.db.prepare('SELECT result_json, questions_json FROM voice_work_events').all(),
      ),
    ).not.toContain(secret);
  });

  it('bounds retained events per request and expires old events without losing sequence monotonicity', async () => {
    const f = await fixture();
    const first = await f.journal.append(f.result);
    for (let index = 0; index < 65; index++) await f.journal.append({ ...f.result, runId: randomUUID() });
    expect(await f.storage.database.db.prepare('SELECT COUNT(*) AS total FROM voice_work_events').get()).toEqual({
      total: 64,
    });
    expect(await f.journal.accept(f.access, first.eventId)).toBe(false);
    const latest = (await f.journal.list(f.access))[0];
    await f.journal.accept(f.access, latest.eventId);
    await f.storage.database.db.exec('UPDATE voice_work_events SET created_at = 0');
    expect(await f.journal.list(f.access)).toEqual([]);
    const next = await f.journal.append({ ...f.result, runId: randomUUID() });
    expect(next.sequence).toBeGreaterThan(latest.sequence);
    expect(
      await f.storage.database.db.prepare('SELECT COUNT(*) AS total FROM voice_work_event_receipts').get(),
    ).toEqual({
      total: 0,
    });
  });
});
