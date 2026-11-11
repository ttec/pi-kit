import { DestroyRef, Injectable, inject } from '@angular/core';
import { ApiClient, unwrap, voiceLiveDebugHistory } from '@pi-kit/api';
import { VoiceDebugHistory } from '@pi-kit/chat/feature-voice';
import { VoiceDebugHistorySchema, type VoiceChatRef, type VoiceDebugEntry } from '@pi-kit/protocol';
import { VoiceDesktopSurface } from './voice-conversation-adapters';

@Injectable()
export class DesktopVoiceDebugHistory extends VoiceDebugHistory {
  private readonly api = inject(ApiClient);
  private readonly surface = inject(VoiceDesktopSurface);
  private readonly lifetime = inject(DestroyRef);
  private selected?: { signature: string; receive(entries: readonly VoiceDebugEntry[]): void };
  private last?: VoiceChatRef;
  private request?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;

  constructor() {
    super();
    this.lifetime.onDestroy(() => this.cancel());
  }

  override observe(ref: VoiceChatRef, receive: (entries: readonly VoiceDebugEntry[]) => void): () => void {
    this.cancel();
    this.last = ref;
    const observer = (this.selected = { signature: '[]', receive });
    void this.poll();
    return () => {
      if (this.selected !== observer) return;
      this.selected = undefined;
      this.cancel();
      this.schedule(20_000);
    };
  }

  private async poll(): Promise<void> {
    const ref = this.last;
    if (!ref || this.lifetime.destroyed) return;
    const observer = this.selected;
    const request = (this.request = new AbortController());
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(2500)]);
    try {
      const { handle } = await this.surface.open(signal);
      const sentAt = Date.now();
      const page = VoiceDebugHistorySchema.parse(
        await unwrap(
          voiceLiveDebugHistory({
            client: this.api.client,
            body: { handle, voiceChatRef: ref, ...(observer ? {} : { keepSurface: true }) },
            signal,
          }),
        ),
      );
      signal.throwIfAborted();
      if (this.request !== request) return;
      this.surface.renew(handle, sentAt);
      if (observer) this.publish(observer, page.entries);
    } catch {
      if (observer && this.request === request && !request.signal.aborted) this.publish(observer, []);
    } finally {
      if (this.request === request) {
        this.request = undefined;
        this.schedule(observer ? 900 : 20_000);
      }
    }
  }

  private publish(
    observer: NonNullable<DesktopVoiceDebugHistory['selected']>,
    entries: readonly VoiceDebugEntry[],
  ): void {
    const signature = JSON.stringify(entries);
    if (signature === observer.signature) return;
    observer.signature = signature;
    observer.receive(entries);
  }

  private schedule(ms: number): void {
    if (!this.lifetime.destroyed) this.timer = setTimeout(() => void this.poll(), ms);
  }

  private cancel(): void {
    clearTimeout(this.timer);
    this.request?.abort();
    this.request = undefined;
  }
}
