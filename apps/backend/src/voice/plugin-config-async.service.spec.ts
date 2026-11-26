import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemorySecretStore } from '@pi-kit/secret-store';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DatabaseService } from '../db/database.service';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { PluginConfigRepository } from '../db/plugin-config.repository';
import { VoiceChatsRepository } from '../db/voice-chats.repository';
import { SecretsService } from '../secrets/secrets.service';
import { PluginConfigService } from './plugin-config.service';
import { VoiceChatsService } from './voice-chats.service';
import { VoicePluginRegistry } from './plugin-registry';

it('saves and replays a secret-bearing configuration through awaited service boundaries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-config-async-service-'));
  const database = await DatabaseService.create({ dataDir: dir });
  try {
    const instance = new InstanceRepository(database),
      meta = new MetaRepository(database);
    const store = new MemorySecretStore(),
      read = vi.spyOn(store, 'get');
    const repository = new PluginConfigRepository(database);
    const chats = new VoiceChatsService(new VoiceChatsRepository(database), instance, meta);
    const registry = new VoicePluginRegistry();
    const canonical = z.strictObject({
      profileId: z.literal('fake'),
      fixedConfig: z.strictObject({ model: z.string() }),
      mutableConfig: z.strictObject({ voice: z.string() }),
    });
    registry.register(
      {
        pluginId: 'fake-plugin',
        pluginVersion: '1',
        settingsResourceId: 'fake-editor',
        profiles: [
          { profileId: 'fake', configSchemaVersion: 1, candidateSchemaId: 'Candidate', canonicalSchemaId: 'Canonical' },
        ],
      },
      [
        {
          profileId: 'fake',
          configSchemaVersion: 1,
          secretSlots: ['speech'],
          normalize: (value) => canonical.parse(value),
          canonicalSchema: canonical,
        },
      ],
    );
    const service = new PluginConfigService(
      registry,
      chats,
      repository,
      new SecretsService(store, { dataDir: dir }, meta),
    );
    const binding = {
      dialogId: randomUUID(),
      pluginId: 'fake-plugin',
      profileId: 'fake',
      configSchemaVersion: 1,
      uiLanguage: 'en',
      scope: 'voiceChat',
      mode: 'create',
      createId: randomUUID(),
      projectRef: { instanceId: instance.instanceId, cwd: dir },
      title: 'Saved chat',
    };
    const dialog = await service.open(binding);
    expect(read).not.toHaveBeenCalled();
    const message = {
      v: 1,
      dialogId: dialog.dialogId,
      messageId: randomUUID(),
      type: 'candidate',
      payload: {
        config: { profileId: 'fake', fixedConfig: { model: 'saved' }, mutableConfig: { voice: 'low' } },
        secretChanges: { speech: { action: 'replace', value: 'private-provider-key' } },
      },
    };
    const saved = await service.save(dialog, message);
    expect(saved.reply.type).toBe('saved');
    expect(await service.save(dialog, message)).toEqual(saved);
    expect(JSON.stringify(saved)).not.toContain('private-provider-key');
    expect((await chats.getConfig(saved.voiceChatRef!))?.fixedConfig).toEqual({ model: 'saved' });
    expect(await repository.getReferences('voice-chat:' + binding.createId)).toEqual({
      speech: expect.stringMatching(/^voice-credential-/),
    });
    const restored = await service.open(binding);
    expect(await service.save(restored, message)).toEqual(saved);
    await service.close(restored);
    expect((await service.save(restored, message)).reply.type).toBe('saveFailed');
    service.quiesce();
  } finally {
    await database.onApplicationShutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
