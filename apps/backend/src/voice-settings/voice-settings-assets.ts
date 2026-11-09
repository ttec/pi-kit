import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';

export interface VoiceSettingsAsset {
  resourceId: string;
  /** Self-contained bundled JavaScript. Host registration only; never a dialog-supplied URL or path. */
  script: string;
  style: string;
}

@Injectable()
export class VoiceSettingsAssets {
  private readonly assets = new Map<string, Readonly<VoiceSettingsAsset>>();

  register(asset: VoiceSettingsAsset): void {
    if (!/^[A-Za-z][A-Za-z0-9._-]{0,255}$/.test(asset.resourceId) || this.assets.has(asset.resourceId)) {
      throw new Error('Invalid or duplicate voice settings resource.');
    }
    this.assets.set(asset.resourceId, Object.freeze({ ...asset }));
  }

  get(resourceId: string): Readonly<VoiceSettingsAsset> | undefined {
    return this.assets.get(resourceId);
  }
}

/** Hash the exact inline bytes. Nothing else, including images, forms or child frames, may leave this document. */
export function voiceSettingsDocument(runtime: string, asset: VoiceSettingsAsset): { html: string; csp: string } {
  const scripts = [runtime, asset.script].map((source) => source.replace(/<\/script/gi, '<\\/script'));
  // A style cannot terminate its raw-text element. Bundled styles do not require literal markup.
  const style = asset.style.replaceAll('<', '\\3c ');
  const hash = (source: string) => `'sha256-${createHash('sha256').update(source).digest('base64')}'`;
  const csp = [
    "default-src 'none'",
    `script-src ${scripts.map(hash).join(' ')}`,
    `style-src ${hash(style)}`,
    "connect-src 'none'",
    "webrtc 'block'",
    "img-src 'none'",
    "font-src 'none'",
    "media-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    'sandbox allow-scripts',
  ].join('; ');
  return {
    csp,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Voice settings</title><style>${style}</style></head><body><main id="settings"></main>${scripts.map((script) => `<script>${script}</script>`).join('')}</body></html>`,
  };
}
