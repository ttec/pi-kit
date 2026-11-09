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

  it('hashes the exact scripts and escapes document end tags without widening CSP', () => {
    const document = voiceSettingsDocument('window.runtime = true;', {
      resourceId: 'test',
      script: 'window.text = "</script><img src=https://outside.test>";',
      style: '',
    });
    expect(document.html.match(/<script>/g)).toHaveLength(2);
    expect(document.html).not.toContain('</script><img');
    expect(document.csp).toContain("default-src 'none'");
    expect(document.csp).toContain('sandbox allow-scripts');
    expect(document.csp).not.toContain('https:');
  });
});
