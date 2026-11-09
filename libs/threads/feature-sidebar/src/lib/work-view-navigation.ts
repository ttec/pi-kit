import { Injectable, inject } from '@angular/core';
import { EnvironmentsStore, ToastStore } from '@pi-kit/data-access';
import { Language } from '@pi-kit/i18n';
import type { OpenWorkbenchRequest } from '@pi-kit/protocol';
import { OpenWorkbench } from '@pi-kit/threads/data';

/** Register this as the shell's OpenWorkbench provider on desktop. */
@Injectable()
export class DesktopOpenWorkbench extends OpenWorkbench {
  override async open(ref: OpenWorkbenchRequest): Promise<void> {
    const bridge = window.piKit;
    if (!bridge?.openWorkbench) throw new Error('Opening another workbench requires the desktop app.');
    await bridge.openWorkbench(ref);
  }
}

/** Chooses a work view while the shell retains ownership of the active voice session and visible view. */
@Injectable({ providedIn: 'root' })
export class WorkViewNavigation {
  private readonly environments = inject(EnvironmentsStore);
  private readonly desktop = inject(OpenWorkbench, { optional: true });
  private readonly toasts = inject(ToastStore);
  private readonly language = inject(Language);

  async open(ref: OpenWorkbenchRequest, voiceActive: boolean, selectWork: (threadId: string) => void): Promise<void> {
    if (ref.instanceId === this.environments.ownerId()) {
      selectWork(ref.threadId);
      return;
    }

    try {
      if (!voiceActive && !this.environments.context.fixedOwner) await this.environments.navigate(ref);
      else {
        if (!this.desktop) throw new Error('The separate workbench provider is unavailable.');
        await this.desktop.open(ref);
      }
    } catch {
      this.toasts.show('error', this.language.t('threads.voiceSidebar.workUnavailable'));
    }
  }
}
