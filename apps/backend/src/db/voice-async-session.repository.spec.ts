import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DatabaseService } from './database.service';
import { MetaRepository } from './meta.repository';
import { VoiceChatsRepository } from './voice-chats.repository';
import { VoiceSessionRepository } from './voice-session.repository';
import { VoiceSessionWriteGuard } from './voice-session-write-guard';
import { VoiceHistoryRepository } from './voice-history.repository';
import { VoiceInputRepository } from './voice-input.repository';
import { VoiceStateRepository } from './voice-state.repository';
import { WorkDeliveriesRepository } from './work-deliveries.repository';
import { VoiceWorkEventsRepository } from './voice-work-events.repository';
import type { RedactionService } from './redaction.service';
import { VoiceConversationReceiptRepository } from './voice-conversation-receipt.repository';

it('preserves saved history and state while rejecting delayed events from a replaced session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-voice-async-session-'));
  const database = await DatabaseService.create({ dataDir: dir });
  try {
    await new MetaRepository(database).touchWorkspace(dir);
    const guard = new VoiceSessionWriteGuard(database, { now: () => 1_000_000 });
    const history = new VoiceHistoryRepository(database, guard);
    const inputs = new VoiceInputRepository(database, guard, history);
    const state = new VoiceStateRepository(database, guard, history);
    const receipts = new VoiceConversationReceiptRepository(database, guard, history);
    const sessions = new VoiceSessionRepository(database, guard, receipts);
    const chatId = randomUUID();
    await new VoiceChatsRepository(database).create({
      id: chatId,
      createId: 'create',
      createFingerprint: 'fingerprint',
      projectCwd: dir,
      title: 'Saved',
      createdAt: 1,
      pluginId: 'saved',
      profileId: 'saved',
      configSchemaVersion: 1,
      fixedConfig: {},
      mutableConfig: {},
      configRevision: 0,
      provenance: { pluginVersion: '1' },
    });
    const voiceChatRef = { instanceId: database.instanceId, voiceChatId: chatId };
    const first = await sessions.start({ voiceChatRef, startId: randomUUID(), surfaceId: 'old' });
    if (first.kind !== 'assigned') throw new Error('Expected assignment');
    const old = await sessions.binding(first.status.session);
    await sessions.ready(old);
    expect(await sessions.assertCurrentAudio(old)).toBe(true);
    const deliveries = new WorkDeliveriesRepository(database, history);
    const requestId = randomUUID(),
      threadRef = { instanceId: database.instanceId, threadId: 'work' };
    await deliveries.prepareSenderOnce(
      { requestId, threadRef, text: 'assignment', images: [], fileRefs: [], chips: [], options: { delivery: 'steer' } },
      { authority: old, original: { callerId: 'owner', selectedTarget: 'current' } },
      async () => true as const,
    );
    const repeated = await deliveries.prepareSenderOnce(
      { requestId, threadRef, text: 'assignment', images: [], fileRefs: [], chips: [], options: { delivery: 'steer' } },
      { authority: old, original: { callerId: 'owner', selectedTarget: 'current' } },
      async () => true as const,
    );
    expect(repeated.kind).toBe('observed');
    const initialHandoffs = (await history.read(voiceChatRef)).entries;
    expect(initialHandoffs).toHaveLength(1);
    expect(initialHandoffs[0].item?.handoff).toEqual({ version: 2, requestId, threadRef, status: 'unknown' });
    const journal = new VoiceWorkEventsRepository(database, deliveries, {
      extraPatterns: () => [],
    } as unknown as RedactionService);
    const access = {
      source: voiceChatRef,
      origin: old.session,
      assertCurrent: async () => {
        await sessions.assertCurrent(old);
      },
      canReadTarget: async () => true,
      assertAccess: async () => true as const,
    };
    const event = await journal.append({
      requestId,
      threadRef,
      runId: randomUUID(),
      status: 'completed',
      summary: 'Saved result',
    });
    expect((await journal.list(access)).map((item) => item.eventId)).toEqual([event.eventId]);
    expect(await journal.accept(access, event.eventId)).toBe(true);
    expect(await journal.decide(access, event.eventId, { relevance: 'quiet' })).toBe(true);
    expect(await journal.presented(access, event.eventId)).toBe(true);
    expect((await journal.list(access))[0]).toMatchObject({ accepted: true, presented: true });
    await inputs.submit(old, { inputId: randomUUID(), text: 'saved user text' });
    const checkpoint = {
      writeId: randomUUID(),
      expectedRevision: 0,
      formatVersion: 1,
      throughHistorySeq: 1,
      state: { saved: true },
    };
    await state.save(old, checkpoint);
    const utterance = {
      utteranceId: randomUUID(),
      revision: 1,
      role: 'assistant',
      phase: 'partial',
      text: 'old partial',
    };
    await history.transcript(old, utterance);
    const closing = sessions.recover();
    const delayed = history.transcript(old, { ...utterance, revision: 2, phase: 'final', text: 'must never appear' });
    await closing;
    await expect(delayed).rejects.toThrow(/stale|inactive/);
    const next = await sessions.start({ voiceChatRef, startId: randomUUID(), surfaceId: 'new' });
    if (next.kind !== 'assigned') throw new Error('Expected replacement');
    const current = await sessions.binding(next.status.session);
    await sessions.ready(current);
    expect(current.session.generation).toBeGreaterThan(old.session.generation);
    await expect(sessions.assertCurrentAudio(old)).rejects.toThrow(/stale/);
    await expect(journal.list(access)).rejects.toThrow(/stale/);
    await expect(state.save(old, { ...checkpoint, writeId: randomUUID(), expectedRevision: 1 })).rejects.toThrow(
      /stale/,
    );
    await history.discardTerminalReservations();
    await history.transcript(current, {
      ...utterance,
      utteranceId: randomUUID(),
      phase: 'final',
      text: 'new session text',
    });
    await deliveries.advance(requestId, { status: 'submitted' });
    const observation = await deliveries.senderStatus(requestId, threadRef);
    await deliveries.observeSender(observation);
    const saved = await history.read(voiceChatRef);
    const handoffs = saved.entries.filter((entry) => entry.item?.handoff);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0].id).toBe(initialHandoffs[0].id);
    expect(handoffs[0].revision).toBe(1);
    expect(handoffs[0].item?.handoff).toEqual({ version: 2, requestId, threadRef, status: 'submitted' });
    expect(saved.entries.map((row) => row.item?.text)).toEqual([
      'assignment',
      'saved user text',
      undefined,
      'new session text',
    ]);
    expect((await state.load(voiceChatRef, current, [1]))?.state).toEqual({ saved: true });
  } finally {
    await database.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
