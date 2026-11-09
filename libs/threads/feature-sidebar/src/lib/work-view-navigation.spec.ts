import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { EnvironmentsStore, ToastStore } from '@pi-kit/data-access';
import { Language } from '@pi-kit/i18n';
import { OpenWorkbench } from '@pi-kit/threads/data';
import { DesktopOpenWorkbench, WorkViewNavigation } from './work-view-navigation';

describe('work view navigation', () => {
  const current = '11111111-1111-4111-8111-111111111111';
  const remote = '22222222-2222-4222-8222-222222222222';
  const open = vi.fn<(ref: { instanceId: string; threadId: string }) => Promise<void>>();
  const navigate = vi.fn();
  const select = vi.fn();
  const toast = vi.fn();
  const activeVoice = signal({ chat: 'A', context: 'current', target: 'work-target', streaming: true });
  let context: { fixedOwner?: true };

  beforeEach(() => {
    vi.resetAllMocks();
    context = {};
    activeVoice.set({ chat: 'A', context: 'current', target: 'work-target', streaming: true });
    TestBed.configureTestingModule({
      providers: [
        { provide: OpenWorkbench, useClass: DesktopOpenWorkbench },
        { provide: EnvironmentsStore, useValue: { ownerId: () => current, context, navigate } },
        { provide: ToastStore, useValue: { show: toast } },
        { provide: Language, useValue: { t: (key: string) => key } },
      ],
    });
  });

  async function inspect(instanceId: string, voiceActive: boolean): Promise<void> {
    const previous = window.piKit;
    window.piKit = { getBackendUrl: async () => '', openWorkbench: open };
    try {
      await TestBed.inject(WorkViewNavigation).open({ instanceId, threadId: 'thread-1' }, voiceActive, select);
    } finally {
      window.piKit = previous;
    }
  }

  it('selects same-owner work in the existing shell and leaves active voice A untouched', async () => {
    const before = activeVoice();
    await inspect(current, true);
    expect(select).toHaveBeenCalledExactlyOnceWith('thread-1');
    expect(open).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(activeVoice()).toBe(before);
  });

  it('opens a separate remote workbench and preserves the original surface with voice A active', async () => {
    const before = activeVoice();
    open.mockResolvedValueOnce(undefined);
    await inspect(remote, true);
    expect(open).toHaveBeenCalledExactlyOnceWith({ instanceId: remote, threadId: 'thread-1' });
    expect(select).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(activeVoice()).toBe(before);
  });

  it('shows the remote-open failure without selecting, reloading or ending voice A', async () => {
    const before = activeVoice();
    open.mockRejectedValueOnce(new Error('Native admission refused'));
    await inspect(remote, true);
    expect(toast).toHaveBeenCalledExactlyOnceWith('error', 'threads.voiceSidebar.workUnavailable');
    expect(select).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(activeVoice()).toBe(before);
  });

  it('keeps ordinary no-voice navigation and never reassigns a fixed workbench', async () => {
    await inspect(remote, false);
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ instanceId: remote, threadId: 'thread-1' });
    expect(open).not.toHaveBeenCalled();

    context.fixedOwner = true;
    open.mockResolvedValueOnce(undefined);
    await inspect(remote, false);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledExactlyOnceWith({ instanceId: remote, threadId: 'thread-1' });
  });
});
