import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { VoiceCaptionStreamEvent } from '@pi-kit/protocol';
import { VoiceCaptionFeed } from './voice-caption-feed';

it('retains only bounded latest caption revisions and resumes after backpressure', () => {
  const feed = new VoiceCaptionFeed({
    sessionId: randomUUID(),
    generation: 1,
    voiceChatRef: { instanceId: randomUUID(), voiceChatId: randomUUID() },
  });
  const ids = Array.from({ length: 140 }, () => randomUUID());
  const publish = (utteranceId: string, revision: number) =>
    feed.publish({
      utteranceId,
      revision,
      role: 'user',
      phase: 'partial',
      text: `Revision ${revision}`,
      presentation: { blockOrder: 0, fragmentOrder: 0 },
    });
  for (const id of ids) publish(id, 1);
  publish(ids[139], 2);
  const first: VoiceCaptionStreamEvent[] = [];
  const closed = vi.fn();
  feed.subscribe(
    0,
    (event) => {
      first.push(event);
      return false;
    },
    closed,
  );
  expect(first.map(({ seq }) => seq)).toEqual([13]);
  expect(closed).toHaveBeenCalledOnce();

  const remainder: VoiceCaptionStreamEvent[] = [];
  const stop = vi.fn();
  feed.subscribe(
    13,
    (event) => {
      remainder.push(event);
      return true;
    },
    stop,
  );
  expect(remainder).toHaveLength(127);
  expect(remainder.at(-1)?.payload).toMatchObject({ utteranceId: ids[139], revision: 2 });
  feed.close();
  expect(stop).toHaveBeenCalledOnce();
});
