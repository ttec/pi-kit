import { updateLiveTranscript, type LiveTranscriptEvent } from '@pi-kit/chat/data';
import type { HistoryItem } from '@pi-kit/protocol';
import { voiceTranscriptRows } from './voice-transcript-rows';

const history = (id: string, role: HistoryItem['role'], text: string): HistoryItem => ({
  id,
  sourceEntryId: id,
  type: 'message',
  role,
  text,
});

function stream() {
  let live: Parameters<typeof voiceTranscriptRows>[1];
  return {
    emit: (...events: LiveTranscriptEvent[]) => {
      for (const event of events) live = updateLiveTranscript(live, event);
    },
    rows: (...items: HistoryItem[]) => voiceTranscriptRows(items, live),
    state: () => live,
  };
}

const utterance =
  (utteranceId: string, role: 'user' | 'assistant', blockOrder: number, fragmentOrder = blockOrder * 100) =>
  (text: string, revision = 1, phase: 'partial' | 'final' = 'partial'): LiveTranscriptEvent => ({
    type: 'updated',
    utteranceId,
    role,
    blockOrder,
    fragmentOrder,
    text,
    revision,
    phase,
  });

const stored = (utteranceId: string, messageId: string, revision = 2): LiveTranscriptEvent => ({
  type: 'stored',
  utteranceId,
  messageId,
  revision,
});

describe('voice transcript rows', () => {
  it('revises the same user block through pauses and uses stable fragment order', () => {
    const s = stream();
    const first = utterance('first', 'user', 0);
    const second = utterance('second', 'user', 0, 1);
    s.emit(first('Take a'));
    const [{ key }] = s.rows();
    expect(s.rows().map(({ item }) => item.text)).toEqual(['Take a']);
    s.emit(second('and make'));
    expect(s.rows()).toMatchObject([{ key, item: { text: 'Take a and make' } }]);
    s.emit(first('Take a note', 2, 'final'), second('and make a list', 2));
    expect(s.rows()).toMatchObject([{ key, item: { text: 'Take a note and make a list' } }]);
  });

  it('orders the user before its reply and places interrupted replies before the next user block', () => {
    const s = stream();
    const user = utterance('user', 'user', 0);
    const assistant = utterance('assistant', 'assistant', 1);
    const nextUser = utterance('next', 'user', 2);
    s.emit(assistant('I can'));
    const [reply] = s.rows();
    s.emit(user('Please review', 1), nextUser('Wait'), assistant('I can review', 2, 'final'));
    expect(s.rows().map(({ item }) => item.text)).toEqual(['Please review', 'I can review', 'Wait']);
    expect(s.rows()[1].key).toBe(reply.key);
    s.emit(user('Please review the notes', 2, 'final'));
    expect(s.rows().map(({ item }) => item.text)).toEqual(['Please review the notes', 'I can review', 'Wait']);
  });

  it('ignores duplicate and stale revisions and applies a final correction at the same revision', () => {
    const s = stream();
    const user = utterance('user', 'user', 0);
    s.emit(user('Start', 2));
    const current = s.state();
    s.emit(user('Start', 2), user('Sta', 1));
    expect(s.state()).toBe(current);
    s.emit(user('Restart', 2, 'final'), user('Start the', 3));
    expect(s.rows().map(({ item }) => item.text)).toEqual(['Restart']);
  });

  it('reconciles stored fragments without replacing blocks or duplicating history', () => {
    const s = stream();
    const user = utterance('user', 'user', 0);
    const reply = utterance('reply', 'assistant', 1);
    const earlier = history('older', 'assistant', 'Earlier history');
    const savedReply = history('saved-reply', 'assistant', 'Confirmed reply');
    const savedUser = history('saved-user', 'user', 'Confirmed question');
    s.emit(user('Draft question'), stored('reply', savedReply.id), reply('Draft reply'));
    const [, userRow, replyRow] = s.rows(earlier);
    s.emit(stored('user', savedUser.id));
    expect(s.rows(earlier, savedReply, savedUser)).toMatchObject([
      { item: earlier },
      { key: userRow.key, item: { text: 'Confirmed question' } },
      { key: replyRow.key, item: { text: 'Confirmed reply' } },
    ]);
    const oldest = history('oldest', 'user', 'Oldest history');
    expect(
      s
        .rows(oldest, earlier, savedReply, savedUser)
        .map(({ key }) => key)
        .slice(1),
    ).toEqual(s.rows(earlier, savedReply, savedUser).map(({ key }) => key));
  });

  it('replaces several stored fragments with one visual block without merging durable history', () => {
    const s = stream();
    const first = history('one', 'user', 'First.');
    const second = history('two', 'user', 'Second.');
    s.emit(
      utterance('a', 'user', 0)('First.'),
      utterance('b', 'user', 0, 1)('Second.'),
      stored('a', first.id),
      stored('b', second.id),
    );
    expect(s.rows(first, second).map(({ item }) => item.text)).toEqual(['First. Second.']);
    expect(voiceTranscriptRows([first, second]).map(({ item }) => item)).toEqual([first, second]);
  });

  it('reopens stored blocks in speech order with their live keys and keeps older legacy rows', () => {
    const earlier = history('legacy', 'assistant', 'Earlier');
    const reply = history('reply', 'assistant', 'Yes.');
    const first = history('a', 'user', 'First.');
    const second = history('b', 'user', 'Second.');
    const metadata = [
      { messageId: reply.id, sessionId: 'session', blockOrder: 1, fragmentOrder: 100 },
      { messageId: first.id, sessionId: 'session', blockOrder: 0, fragmentOrder: 0 },
      { messageId: second.id, sessionId: 'session', blockOrder: 0, fragmentOrder: 1 },
    ];
    const items = [earlier, reply, first, second];
    const s = stream();
    s.emit(utterance('b', 'user', 0, 1)('Second.'), stored('b', second.id));
    const scope = {
      retired: false,
      session: { sessionId: 'session', generation: 1, voiceChatRef: { instanceId: 'i', voiceChatId: 'c' } },
    };
    const before = voiceTranscriptRows(items, s.state(), scope, metadata);
    const reopened = voiceTranscriptRows(items, undefined, undefined, metadata);
    expect(reopened).toEqual(before);
    expect(reopened.map(({ item }) => item.text)).toEqual(['Earlier', 'First. Second.', 'Yes.']);
  });

  it('splits an existing same-role block when an intervening reply arrives late, including on reopen', () => {
    const s = stream();
    const first = history('first', 'user', 'First');
    const reply = history('reply', 'assistant', 'Reply');
    const later = history('later', 'user', 'Later');
    const continuation = history('continuation', 'user', 'Continued');
    const closed = history('closed', 'assistant', 'Separate response');
    const explicit = history('explicit', 'assistant', 'Another response');
    const ordered = [
      [first, 100, 100],
      [reply, 200, 200],
      [later, 100, 300],
      [continuation, 100, 400],
      [closed, 500, 500],
      [explicit, 600, 600],
    ] as const;
    const emit = ([item, block, order]: (typeof ordered)[number]) =>
      s.emit(utterance(item.id, item.role as 'user' | 'assistant', block, order)(item.text), stored(item.id, item.id));
    emit(ordered[0]);
    emit(ordered[2]);
    expect(s.rows().map(({ item }) => item.text)).toEqual(['First Later']);
    const [{ key }] = s.rows();
    for (const index of [1, 3, 4, 5]) emit(ordered[index]);
    const live = s.rows();
    expect(live[0].key).toBe(key);
    const expected = ['First', 'Reply', 'Later Continued', 'Separate response', 'Another response'];
    expect(live.map(({ item }) => item.text)).toEqual(expected);
    const metadata = ordered.map(([{ id }, blockOrder, fragmentOrder]) => ({
      messageId: id,
      sessionId: 'saved-session',
      blockOrder,
      fragmentOrder,
    }));
    const reopened = voiceTranscriptRows(
      [first, later, continuation, reply, explicit, closed],
      undefined,
      undefined,
      metadata,
    );
    expect(reopened.map(({ item }) => item.text)).toEqual(expected);
  });
});
