import { Component, computed, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideCopilotKit } from '@copilotkit/angular';
import { updateLiveTranscript, type LiveTranscript } from '@pi-kit/chat/data';
import type { HistoryPage, VoiceDebugEntry } from '@pi-kit/protocol';
import { VoiceTranscript } from './voice-transcript';

@Component({
  imports: [VoiceTranscript],
  template: `
    <div cdkscrollable>
      <pk-voice-transcript
        [visit]="1"
        [status]="page() ? 'ready' : 'loading'"
        [page]="page()"
        [live]="live()"
        [debugEntries]="debug()"
      />
    </div>
  `,
})
class TranscriptFixture {
  readonly fragments = signal<LiveTranscript | undefined>(undefined);
  readonly debug = signal<VoiceDebugEntry[] | undefined>(undefined);
  readonly live = computed(() => {
    const fragments = this.fragments();
    return (
      fragments && {
        fragments,
        retired: false,
        session: {
          sessionId: 'session',
          generation: 1,
          voiceChatRef: { instanceId: 'instance', voiceChatId: 'chat' },
        },
      }
    );
  });
  readonly page = signal<HistoryPage | undefined>(undefined);
}

describe('voice transcript', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('renders a debug block only when supplied, directly under the matching stored utterance', () => {
    TestBed.configureTestingModule({ providers: [provideCopilotKit({})] });
    const fixture = TestBed.createComponent(TranscriptFixture);
    const { page, debug } = fixture.componentInstance;
    page.set({
      chatRef: { type: 'voice', instanceId: 'i', voiceChatId: 'c' },
      snapshotId: 'snapshot',
      items: [
        { id: 'first', sourceEntryId: 'first', role: 'user', type: 'message', text: 'Earlier question' },
        { id: 'second', sourceEntryId: 'second', role: 'user', type: 'message', text: 'Latest question' },
      ],
    });
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('pk-voice-raw-debug')).toBeNull();
    debug.set([
      {
        sessionId: 'session',
        turnId: 'trace',
        source: 'microphone',
        messageId: 'second',
        steps: [{ stage: 'noDispatch', reason: 'selectorDeclined' }],
      },
    ]);
    fixture.detectChanges();
    const [first, second] = root.querySelectorAll('ol > li.pk-virtual-row');
    expect(first.querySelector('pk-voice-raw-debug')).toBeNull();
    expect(second.querySelector('pk-voice-raw-debug')?.textContent).toContain('No host dispatch observed');
  });

  it('follows live-only row growth at the bottom and resumes following after reading older messages', () => {
    let resize: () => void = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    TestBed.configureTestingModule({ providers: [provideCopilotKit({})] });
    const fixture = TestBed.createComponent(TranscriptFixture);
    const { fragments: live, page } = fixture.componentInstance;
    fixture.detectChanges();
    const scroller = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[cdkscrollable]')!;
    const rows = () => [...scroller.querySelectorAll('ol > li')];
    const rowHeight = (row: Element) => {
      if (row.textContent?.includes('third line')) return 240;
      if (row.textContent?.includes('second line')) return 180;
      return 120;
    };
    let scrollTop = 0;
    let lateGrowth = 0;
    Object.defineProperties(scroller, {
      clientHeight: { get: () => 200 },
      scrollHeight: { get: () => 300 + lateGrowth + rows().reduce((height, row) => height + rowHeight(row), 0) },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => (scrollTop = Math.min(value, scroller.scrollHeight - scroller.clientHeight)),
      },
    });

    page.set({
      chatRef: { type: 'voice', instanceId: 'instance', voiceChatId: 'chat' },
      snapshotId: 'snapshot',
      items: ['oldest', 'older'].map((id) => ({ id, sourceEntryId: id, type: 'message', role: 'assistant', text: id })),
    });
    fixture.detectChanges();
    const [oldest] = rows();
    vi.spyOn(oldest, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 300 - scrollTop, 200, 120));

    const caption = {
      type: 'updated',
      utteranceId: 'question',
      role: 'user',
      blockOrder: 0,
      fragmentOrder: 0,
    } as const;
    const update = (text: string, revision: number) => {
      live.update((state) => updateLiveTranscript(state, { ...caption, revision, phase: 'partial', text }));
      fixture.detectChanges();
    };
    const bottom = () => scroller.scrollHeight - scroller.clientHeight;

    update('first line', 1);
    const question = rows()[2];
    expect(scroller.scrollTop).toBe(bottom());
    lateGrowth = 80;
    scroller.dispatchEvent(new Event('scroll'));
    resize();
    expect(scroller.scrollTop).toBe(bottom());
    const firstBottom = bottom();
    update('first line and second line', 2);
    expect(rows()[2]).toBe(question);
    expect(bottom()).toBe(firstBottom + 60);
    expect(scroller.scrollTop).toBe(bottom());

    scroller.scrollTop = 320;
    scroller.dispatchEvent(new Event('scroll'));
    const readingPosition = oldest.getBoundingClientRect().top;
    update('first line and second line and third line', 3);
    expect(rows()[2]).toBe(question);
    expect(scroller.scrollTop).toBe(320);
    expect(oldest.getBoundingClientRect().top).toBe(readingPosition);
    lateGrowth = 120;
    resize();
    expect(scroller.scrollTop).toBe(320);

    scroller.scrollTop = bottom();
    scroller.dispatchEvent(new Event('scroll'));
    const beforeReply = bottom();
    live.update((state) =>
      updateLiveTranscript(state, {
        ...caption,
        utteranceId: 'reply',
        role: 'assistant',
        blockOrder: 1,
        revision: 1,
        phase: 'partial',
        text: 'Reply',
      }),
    );
    fixture.detectChanges();
    expect(rows()[3].textContent).toContain('Reply');
    expect(bottom()).toBe(beforeReply + 120);
    expect(scroller.scrollTop).toBe(bottom());
  });

  it('shows captions before history loads and preserves the DOM row through final storage and history browsing', () => {
    TestBed.configureTestingModule({ providers: [provideCopilotKit({})] });
    const fixture = TestBed.createComponent(TranscriptFixture);
    const { fragments: live, page } = fixture.componentInstance;
    fixture.detectChanges();
    const scroller = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[cdkscrollable]')!;
    const rows = () => [...scroller.querySelectorAll('ol > li')];
    let scrollTop = 0;
    Object.defineProperties(scroller, {
      clientHeight: { get: () => 200 },
      scrollHeight: { get: () => 300 + rows().length * 200 },
      scrollTop: {
        get: () => scrollTop,
        set: (value: number) => (scrollTop = Math.min(value, scroller.scrollHeight - 200)),
      },
    });

    const caption = {
      type: 'updated',
      utteranceId: 'utterance',
      role: 'user',
      blockOrder: 0,
      fragmentOrder: 0,
    } as const;
    live.update((state) => updateLiveTranscript(state, { ...caption, revision: 1, phase: 'partial', text: 'Start' }));
    fixture.detectChanges();
    const [row] = rows();
    expect(row.textContent).toContain('Start');
    expect(scroller.scrollTop).toBe(300);

    page.set({
      chatRef: { type: 'voice', instanceId: 'instance', voiceChatId: 'chat' },
      snapshotId: 'snapshot',
      items: [{ id: 'old', sourceEntryId: 'old', type: 'message', role: 'assistant', text: 'Earlier message' }],
    });
    fixture.detectChanges();
    expect(rows()[1]).toBe(row);
    expect(scroller.scrollTop).toBe(500);
    scroller.scrollTop = 90;
    scroller.dispatchEvent(new Event('scroll'));

    live.update((state) =>
      updateLiveTranscript(state, { ...caption, revision: 2, phase: 'final', text: 'Start again' }),
    );
    live.update((state) =>
      updateLiveTranscript(state, { type: 'stored', utteranceId: 'utterance', revision: 2, messageId: 'saved' }),
    );
    page.update((value) => ({
      ...value!,
      items: [
        ...value!.items,
        { id: 'saved', sourceEntryId: 'saved', type: 'message', role: 'user', text: 'Start again' },
      ],
    }));
    fixture.detectChanges();
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toBe(row);
    expect(row.textContent).toContain('Start again');
    expect(scroller.scrollTop).toBe(90);
  });
});
