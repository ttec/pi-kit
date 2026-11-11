import { Component, input } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideMockApi, voiceCatalogList } from '@pi-kit/api';
import { EnvironmentsStore } from '@pi-kit/data-access';
import { Language } from '@pi-kit/i18n';
import { VoicePluginDialog, VoiceSettingsSources, type VoiceSettingsSource } from '@pi-kit/settings/api';
import { VoiceThreadsSection } from './voice-threads-section';

@Component({ selector: 'pk-voice-plugin-dialog', template: '' })
class EditorStub {
  readonly source = input.required<VoiceSettingsSource>();
}

it('lists installed profiles and opens the same isolated defaults editor for any selected profile', async () => {
  const instanceId = 'f1a77d38-aa39-45b9-ac63-60a662a9737d';
  const profile = { pluginId: 'another-plugin', profileId: 'a-new-profile', configSchemaVersion: 2 };
  const open = vi.fn(async () => ({ resourceId: 'another-editor' }));
  TestBed.configureTestingModule({
    providers: [
      ...provideMockApi([
        [
          voiceCatalogList,
          async () => ({
            profiles: [{ pluginId: 'pipecat', profileId: 'gpt-live', configSchemaVersion: 1 }, profile],
            chats: [],
            paired: false,
          }),
          () => [],
        ],
      ]),
      { provide: EnvironmentsStore, useValue: { ownerId: () => instanceId } },
      { provide: VoiceSettingsSources, useValue: { open } },
    ],
  });
  TestBed.overrideComponent(VoiceThreadsSection, {
    remove: { imports: [VoicePluginDialog] },
    add: { imports: [EditorStub] },
  });
  const view = TestBed.createComponent(VoiceThreadsSection);
  const element = view.nativeElement as HTMLElement;
  view.detectChanges();
  await vi.waitFor(() => {
    view.detectChanges();
    const labels = Array.from(element.querySelectorAll('li button'), (button) => button.textContent?.trim());
    expect(labels, element.textContent ?? '').toEqual(['Pipecat GPT-Live', 'another-plugin · a-new-profile']);
  });
  element.querySelectorAll<HTMLButtonElement>('li button')[1].click();
  await vi.waitFor(() => {
    view.detectChanges();
    expect(element.querySelector('pk-voice-plugin-dialog')).not.toBeNull();
  });
  expect(open).toHaveBeenCalledWith({
    ...profile,
    kind: 'defaults',
    instanceId,
    uiLanguage: TestBed.inject(Language).code(),
  });
});
