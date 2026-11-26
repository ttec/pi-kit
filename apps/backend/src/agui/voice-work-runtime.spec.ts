import { describe, expect, it, vi } from 'vitest';
import { firstValueFrom, toArray } from 'rxjs';
import type { RunAgentInput } from '@ag-ui/core';
import type { WorkIntakeEnvelope } from '@pi-kit/protocol';
vi.mock('../pi/pi-session.service', () => ({ PiSessionService: class {} }));
import type { PiSessionService } from '../pi/pi-session.service';
import { PiAgent } from './pi-agent';
import { REPEATED_VOICE_REQUEST_INSTRUCTION } from './work-agent-input';
const intake: WorkIntakeEnvelope = {
  requestId: '22222222-2222-4222-8222-222222222222',
  threadRef: { instanceId: '11111111-1111-4111-8111-111111111111', threadId: 'work' },
  text: '  Do the assignment.\n',
  options: { delivery: 'steer' },
  images: [],
  fileRefs: [],
  chips: [],
};
function fixture(busy: boolean) {
  const accepted = vi.fn();
  const sessions = {
    open: vi.fn(async () => ({ threadId: 'work', cwd: process.cwd() })),
    isStreaming: () => busy,
    pendingDialogs: () => [],
    subscribe: () => () => {},
    onUiEvent: () => () => {},
    onDialogRequested: () => () => {},
    mcpAppLookup: () => undefined,
    prompt: vi.fn(async (_id: string, _text: string, options: { onAccepted?: () => void }) => {
      options.onAccepted?.();
    }),
    steer: vi.fn(async (_id: string, _text: string) => 'queued'),
    followUp: vi.fn(async (_id: string, _text: string) => 'queued'),
    abort: vi.fn(),
  };
  const prepareRun = vi.fn(async (_threadId: string) => ({
    cwd: process.cwd(),
    sessionPath: 'unused',
    title: undefined,
  }));
  const work = {
    intake,
    source: 'voice' as const,
    signal: new AbortController().signal,
    accepted,
    began: vi.fn(),
    ended: vi.fn(),
  };
  const agent = new PiAgent(
    sessions as unknown as PiSessionService,
    {
      defaultCwd: process.cwd(),
      carry: new Map(),
      threads: { prepareRun, sessionOpened: vi.fn() },
      relayMcp: async () => undefined,
    },
    work,
  );
  const input = (delivery: 'steer' | 'followUp'): RunAgentInput => ({
    threadId: 'work',
    runId: 'run-1',
    messages: [{ id: intake.requestId, role: 'user', content: intake.text }],
    tools: [],
    context: [],
    state: {},
    forwardedProps: { streamingBehavior: delivery },
  });
  return { accepted, sessions, prepareRun, agent, input };
}
describe('Voice handoff through the ordinary agent', () => {
  it('routes the exact assignment and host ID to the chosen idle thread', async () => {
    const f = fixture(false);
    await firstValueFrom(f.agent.run(f.input('steer')).pipe(toArray()));
    expect(f.prepareRun.mock.calls[0][0]).toBe(intake.threadRef.threadId);
    const [threadId, text] = f.sessions.prompt.mock.calls[0];
    expect(threadId).toBe('work');
    expect(JSON.parse(text)).toEqual({
      metadata: {
        source: 'voice',
        requestId: intake.requestId,
        threadRef: intake.threadRef,
        instruction: REPEATED_VOICE_REQUEST_INSTRUCTION,
      },
      text: intake.text,
    });
    expect(intake.text).toBe('  Do the assignment.\n');
    expect(f.accepted).toHaveBeenCalledWith('submitted');
  });
  it.each(['steer', 'followUp'] as const)('keeps ordinary busy %s behavior with the same ID', async (delivery) => {
    const f = fixture(true);
    await firstValueFrom(f.agent.run(f.input(delivery)).pipe(toArray()));
    expect(f.sessions.prompt).not.toHaveBeenCalled();
    expect(JSON.parse(f.sessions[delivery].mock.calls[0][1] as string).metadata.requestId).toBe(intake.requestId);
    expect(f.accepted).toHaveBeenCalledWith('queued');
  });
  it('does not hand off a cancelled assignment', async () => {
    const f = fixture(false);
    const stop = new AbortController();
    stop.abort();
    const agent = f.agent.cloneForWork({
      intake,
      source: 'voice',
      signal: stop.signal,
      accepted: f.accepted,
      began: vi.fn(),
      ended: vi.fn(),
    });
    await firstValueFrom(agent.run(f.input('steer')).pipe(toArray()));
    expect(f.sessions.prompt).not.toHaveBeenCalled();
    expect(f.accepted).not.toHaveBeenCalled();
  });
});
