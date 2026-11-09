import { Injectable } from '@angular/core';
import type { VoiceSurfaceCaptureClaim, VoiceSurfaceCapturePort } from '@pi-kit/protocol';

/** A revocable capture port for one conversation. An existing loan can still be returned after revocation. */
export type VoiceAudioCaptureScope = VoiceSurfaceCapturePort & VoiceSurfaceCaptureClaim;

export interface LiveVoiceCaptureReservation extends VoiceSurfaceCaptureClaim {
  prepareAudio(): VoiceAudioCaptureScope | undefined;
}

/** One instance per authenticated renderer surface. The app root is the default surface boundary. */
@Injectable({ providedIn: 'root' })
export class VoiceSurfaceCapture implements VoiceSurfaceCapturePort {
  private current?: VoiceSurfaceCaptureClaim;

  acquire(_mode: 'liveVoice' | 'dictation'): VoiceSurfaceCaptureClaim | undefined {
    if (this.current) return undefined;
    const claim = {
      release: () => {
        if (this.current === claim) this.current = undefined;
      },
    };
    this.current = claim;
    return claim;
  }

  /** Retain one surface claim across a switch. Lend device use only to the current conversation. */
  reserveLive(): LiveVoiceCaptureReservation | undefined {
    const owner = this.acquire('liveVoice');
    if (!owner) return undefined;
    let currentScope: VoiceAudioCaptureScope | undefined;
    let loan: VoiceSurfaceCaptureClaim | undefined;
    let retiring = false;
    return {
      release: () => {
        retiring = true;
        currentScope = undefined;
        if (!loan) owner.release();
      },
      prepareAudio: () => {
        if (retiring || currentScope || loan) return undefined;
        const scope: VoiceAudioCaptureScope = {
          acquire: (mode) => {
            if (mode !== 'liveVoice' || currentScope !== scope || loan) return undefined;
            const claim = {
              release: () => {
                if (loan !== claim) return;
                loan = undefined;
                if (retiring) owner.release();
              },
            };
            loan = claim;
            return claim;
          },
          release: () => {
            if (currentScope === scope) currentScope = undefined;
          },
        };
        currentScope = scope;
        return scope;
      },
    };
  }
}
