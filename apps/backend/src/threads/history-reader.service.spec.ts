import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GetChatHistoryReplySchema, GetStoredToolOutputReplySchema, VOICE_CONTRACT_HASHES } from '@pi-kit/protocol';
import { historyApiFixture } from './history-api.fixture';

let owned: Awaited<ReturnType<typeof historyApiFixture>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await owned?.close();
  owned = undefined;
});

describe('history consuming adapter', () => {
  it.each(['stored', 'different-entry'])('binds remote tool output to the requested entry: %s', async (entryId) => {
    const f = (owned = await historyApiFixture('consumer'));
    const target = randomUUID();
    const chatRef = { ...f.chatRef, instanceId: target };
    vi.spyOn(f.proxy, 'history').mockImplementation(async (_owner, _device, operation, input) => ({
      status: 200,
      value: {
        v: 1,
        callId: (input as { callId: string }).callId,
        ok: true,
        result:
          operation === 'capabilities'
            ? {
                ownerInstanceId: target,
                contracts: VOICE_CONTRACT_HASHES.filter(({ name }) => name === 'C-0' || name === 'C-H'),
                operations: [{ op: 'getStoredToolOutput', versions: [1] }],
                historySources: ['work'],
              }
            : {
                chatRef,
                snapshotId: 'snapshot',
                entryId,
                toolName: 'bash',
                isError: false,
                storedTruncated: false,
                text: 'private wrong output',
                offset: 0,
                nextOffset: 20,
                complete: true,
              },
      },
    }));
    const response = GetStoredToolOutputReplySchema.parse(
      await (
        await f.post('/api/chat-history/tool-output', {
          v: 1,
          callId: randomUUID(),
          op: 'getStoredToolOutput',
          params: { chatRef, entryId: 'stored' },
        })
      ).json(),
    );
    if (entryId === 'stored')
      expect(response).toMatchObject({ ok: true, result: { entryId, text: 'private wrong output' } });
    else {
      expect(response).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
      expect(JSON.stringify(response)).not.toContain('private wrong output');
    }
  });

  it.each([
    [404, 'UNSUPPORTED_VERSION'],
    [405, 'UNSUPPORTED_VERSION'],
    [401, 'ACCESS_DENIED'],
    [403, 'ACCESS_DENIED'],
    [503, 'INSTANCE_UNAVAILABLE'],
  ] as const)('keeps capability HTTP %s distinct as %s', async (status, code) => {
    const f = (owned = await historyApiFixture('consumer'));
    const target = randomUUID();
    const transport = vi.spyOn(f.proxy, 'history').mockResolvedValue({ status, value: undefined });
    const call = { ...f.readCall(), params: { ...f.readCall().params, chatRef: { ...f.chatRef, instanceId: target } } };
    const response = GetChatHistoryReplySchema.parse(await (await f.post('/api/chat-history/read', call)).json());
    expect(response).toMatchObject({ ok: false, error: { code } });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0]).toBe(target);
    expect(transport.mock.calls[0][2]).toBe('capabilities');
  });

  it.each(['malformed', 'owner', 'hash', 'operation', 'callId', 'denied', 'transport'] as const)(
    'blocks new reads for %s capability evidence without changing destination',
    async (defect) => {
      const f = (owned = await historyApiFixture('consumer'));
      const target = randomUUID();
      const transport = vi.spyOn(f.proxy, 'history').mockImplementation(async (_owner, _device, _operation, input) => {
        if (defect === 'transport') throw new Error('connection lost');
        const { callId } = input as { callId: string };
        return {
          status: 200,
          value:
            defect === 'denied'
              ? { v: 1, callId, ok: false, error: { code: 'ACCESS_DENIED', message: 'Denied', recovery: 'none' } }
              : {
                  v: 1,
                  callId: defect === 'callId' ? randomUUID() : callId,
                  ok: true,
                  result: {
                    ownerInstanceId: defect === 'owner' ? randomUUID() : target,
                    contracts: VOICE_CONTRACT_HASHES.filter(({ name }) => name === 'C-0' || name === 'C-H').map(
                      (entry) => ({ ...entry, ...(defect === 'hash' ? { sha256: '0'.repeat(64) } : {}) }),
                    ),
                    operations: defect === 'operation' ? [] : [{ op: 'getChatHistory', versions: [1] }],
                    historySources: ['work'],
                    ...(defect === 'malformed' ? { unverified: true } : {}),
                  },
                },
        };
      });
      const call = {
        ...f.readCall(),
        params: { ...f.readCall().params, chatRef: { ...f.chatRef, instanceId: target } },
      };
      const response = GetChatHistoryReplySchema.parse(await (await f.post('/api/chat-history/read', call)).json());
      const expected =
        defect === 'owner' || defect === 'denied'
          ? 'ACCESS_DENIED'
          : defect === 'hash' || defect === 'operation'
            ? 'UNSUPPORTED_VERSION'
            : 'INSTANCE_UNAVAILABLE';
      expect(response).toMatchObject({ ok: false, error: { code: expected } });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(transport.mock.calls[0][0]).toBe(target);
    },
  );

  it.each(['extra', 'callId', 'owner', 'thread'] as const)(
    'strictly parses the actual remote history reply and rejects %s mismatch',
    async (defect) => {
      const f = (owned = await historyApiFixture('consumer'));
      const target = randomUUID();
      const chatRef = { ...f.chatRef, instanceId: target };
      const transport = vi.spyOn(f.proxy, 'history').mockImplementation(async (_owner, _device, operation, input) => {
        const { callId } = input as { callId: string };
        const result =
          operation === 'capabilities'
            ? {
                ownerInstanceId: target,
                contracts: VOICE_CONTRACT_HASHES.filter(({ name }) => name === 'C-0' || name === 'C-H'),
                operations: [{ op: 'getChatHistory', versions: [1] }],
                historySources: ['work'],
              }
            : {
                chatRef: {
                  ...chatRef,
                  ...(defect === 'owner' ? { instanceId: randomUUID() } : {}),
                  ...(defect === 'thread' ? { threadId: 'wrong-thread' } : {}),
                },
                snapshotId: 'snapshot',
                items: [],
                ...(defect === 'extra' ? { secret: 'must not escape' } : {}),
              };
        return {
          status: 200,
          value: {
            v: 1,
            callId: operation !== 'capabilities' && defect === 'callId' ? randomUUID() : callId,
            ok: true,
            result,
          },
        };
      });
      const response = GetChatHistoryReplySchema.parse(
        await (
          await f.post('/api/chat-history/read', { ...f.readCall(), params: { chatRef, selection: { kind: 'all' } } })
        ).json(),
      );
      expect(response).toMatchObject({
        ok: false,
        error: { code: defect === 'owner' || defect === 'thread' ? 'ACCESS_DENIED' : 'INSTANCE_UNAVAILABLE' },
      });
      expect(JSON.stringify(response)).not.toContain('must not escape');
      expect(transport).toHaveBeenCalledTimes(2);
      expect(transport.mock.calls.every(([owner]) => owner === target)).toBe(true);
    },
  );
});
