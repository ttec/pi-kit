import { ForbiddenException } from '@nestjs/common';
import type { VoiceWorkAssignment } from '@pi-kit/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { VoicePluginAuthority } from '../db/voice-session.repository';
import type { PeerProxy } from '../peers/peer-proxy';
import { HistoryError } from '../threads/history-errors';
import type { VoiceWorkAssignmentsRepository } from '../db/voice-work-assignments.repository';
import { VoiceCurrentWorkHistory } from './voice-current-work-history';
import type { VoiceHistoryReaderService } from './voice-history-reader.service';

const local = '11111111-1111-4111-8111-111111111111';
const remote = '22222222-2222-4222-8222-222222222222';
const source = { instanceId: local, voiceChatId: '33333333-3333-4333-8333-333333333333' };
const authority: VoicePluginAuthority = {
  session: { voiceChatRef: source, sessionId: '44444444-4444-4444-8444-444444444444', generation: 2 },
  surfaceId: 'desktop',
  pluginId: 'pipecat',
  fixedConfigHash: 'a'.repeat(64),
};
const selected: VoiceWorkAssignment = {
  use: 'selected',
  isCurrent: true,
  lastSuccessfulAction: { kind: 'select', at: '2026-11-10T10:00:00.000Z' },
  chat: {
    chatRef: { type: 'work', instanceId: remote, threadId: 'selected-work' },
    projectRef: { instanceId: remote, cwd: '/project' },
    title: 'Work',
    instanceName: 'Remote',
    projectName: 'Project',
    status: { type: 'work', activity: 'idle', runActive: false, queuedCount: 0 },
  },
};
const callId = '55555555-5555-4555-8555-555555555555';

function fixture(initial = selected) {
  let current = initial;
  let peerRevoked = false;
  let workDeleted = false;
  const stopped = new AbortController();
  const committed = vi.fn();
  const get = vi.fn<VoiceHistoryReaderService['get']>(async (principal, call) => {
    expect((await principal.authorize()).relayAllowed).toBe(true);
    expect(call.params.chatRef).toEqual(initial.chat.chatRef);
    expect(call.params.selection).toEqual({ kind: 'latest', count: 10 });
    return {
      v: 1,
      callId: call.callId,
      ok: true,
      result: { chatRef: call.params.chatRef, snapshotId: 'snapshot', items: [] },
    };
  });
  const service = new VoiceCurrentWorkHistory(
    {
      current: async () => current,
      record: async (binding, chat, action, check) => {
        await check();
        committed(binding, chat, action);
      },
    } satisfies Pick<VoiceWorkAssignmentsRepository, 'current' | 'record'> as unknown as VoiceWorkAssignmentsRepository,
    {
      get,
      assertLocalWorkAccess: async (principal) => {
        await principal.authorize();
        if (workDeleted) throw new HistoryError('NOT_FOUND');
      },
    } satisfies Pick<
      VoiceHistoryReaderService,
      'get' | 'assertLocalWorkAccess'
    > as unknown as VoiceHistoryReaderService,
    {
      pinHistoryOwner: async () => async () => {
        if (peerRevoked) throw new ForbiddenException();
      },
    } satisfies Pick<PeerProxy, 'pinHistoryOwner'> as unknown as PeerProxy,
  );
  return {
    get,
    committed,
    stop: () => stopped.abort(),
    deleteWork: () => {
      workDeleted = true;
    },
    revokePeer: () => {
      peerRevoked = true;
    },
    replace: () => {
      current = {
        ...selected,
        chat: { ...selected.chat, chatRef: { ...selected.chat.chatRef, threadId: 'new-work' } },
      };
    },
    prepare: async (relayAllowed = true) =>
      await service.prepare(
        { authority, signal: stopped.signal, assertCurrent: () => undefined, relayAllowed },
        { callId, count: 10 },
      ),
  };
}

describe('current work history', () => {
  it('records a confirmed read of the exact selected work target at publication', async () => {
    const f = fixture();
    const publish = await f.prepare();
    expect(f.committed).not.toHaveBeenCalled();
    expect(await publish()).toMatchObject({ callId, ok: true, result: { chatRef: selected.chat.chatRef } });
    expect(f.committed).toHaveBeenCalledWith(authority, selected.chat, 'read');
  });

  it('discards a confirmed page if the selection changes or the session ends before publication', async () => {
    const changed = fixture();
    const publish = await changed.prepare();
    changed.replace();
    expect(await publish()).toMatchObject({ callId, ok: false, error: { code: 'ACCESS_DENIED' } });
    expect(changed.committed).not.toHaveBeenCalled();

    const ended = fixture();
    const publishAfterEnd = await ended.prepare();
    ended.stop();
    expect(await publishAfterEnd()).toMatchObject({ callId, ok: false, error: { code: 'ACCESS_DENIED' } });
    expect(ended.committed).not.toHaveBeenCalled();
  });

  it('checks the same peer grant immediately before publishing and recording', async () => {
    const f = fixture();
    const publish = await f.prepare();
    f.revokePeer();
    expect(await publish()).toMatchObject({ callId, ok: false, error: { code: 'ACCESS_DENIED' } });
    expect(f.committed).not.toHaveBeenCalled();
  });

  it('rechecks local thread access before publishing and recording', async () => {
    const f = fixture({
      ...selected,
      chat: {
        ...selected.chat,
        chatRef: { ...selected.chat.chatRef, instanceId: local },
        projectRef: { ...selected.chat.projectRef, instanceId: local },
      },
    });
    const publish = await f.prepare();
    f.deleteWork();
    expect(await publish()).toMatchObject({ callId, ok: false, error: { code: 'NOT_FOUND' } });
    expect(f.committed).not.toHaveBeenCalled();
  });

  it('requires trusted relay permission before reaching a selected remote history', async () => {
    const f = fixture();
    const publish = await f.prepare(false);
    expect(await publish()).toMatchObject({ callId, ok: false, error: { code: 'ACCESS_DENIED' } });
    expect(f.get).not.toHaveBeenCalled();
    expect(f.committed).not.toHaveBeenCalled();
  });
});
