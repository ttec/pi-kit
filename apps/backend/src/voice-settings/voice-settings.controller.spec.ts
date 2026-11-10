import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { VoiceSettingsAssets, voiceSettingsDocument } from './voice-settings-assets';
import { VoiceSettingsController } from './voice-settings.controller';

vi.mock('./voice-settings-runtime.bundle', () => ({ default: 'window.runtimeLoaded = true;' }));

describe('voice settings bootstrap', () => {
  it('only serves host-registered resources with no dynamic path or URL lookup', () => {
    const assets = new VoiceSettingsAssets();
    assets.register({ resourceId: 'test', script: 'window.fixture = true;', style: 'body { color: black; }' });
    const controller = new VoiceSettingsController(assets);
    const headers: Record<string, string> = {};
    const response = {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    };
    const html = controller.frame('test', response as never);
    expect(html).toContain('window.fixture = true;');
    expect(headers['Content-Security-Policy']).toContain("connect-src 'none'");
    expect(headers['Content-Security-Policy']).toContain("img-src 'none'");
    expect(headers['Content-Security-Policy']).not.toContain('unsafe-inline');
    expect(headers['Permissions-Policy']).toContain('microphone=()');
    expect(() => controller.frame('../test', response as never)).toThrow();
    expect(() => controller.frame('missing', response as never)).toThrow();
  });

  it('hashes the normalized inline scripts and styles while escaping document end tags', () => {
    const document = voiceSettingsDocument('window.runtime = true;\r\nwindow.initialized = true;', {
      resourceId: 'test',
      script: 'window.fixture = true;\rwindow.text = "</script><img src=https://outside.test>";',
      style: 'body {\r\n  color: black;\r  --marker: "</style>";\r\n}',
    });
    const scripts = [...document.html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, script]) => script);
    const style = document.html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
    expect(scripts).toEqual([
      'window.runtime = true;\nwindow.initialized = true;',
      'window.fixture = true;\nwindow.text = "<\\/script><img src=https://outside.test>";',
    ]);
    expect(style).toBe('body {\n  color: black;\n  --marker: "\\3c /style>";\n}');
    const hash = (source: string) => `'sha256-${createHash('sha256').update(source).digest('base64')}'`;
    expect(document.csp).toContain(`script-src ${scripts.map(hash).join(' ')};`);
    expect(document.csp).toContain(`style-src ${hash(style!)};`);
    expect(document.csp).toContain("default-src 'none'");
    expect(document.csp).toContain('sandbox allow-scripts');
    expect(document.csp).not.toContain('https:');
  });
});
