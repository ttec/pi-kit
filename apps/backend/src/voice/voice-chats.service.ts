import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  hasSameVoicePluginConfigBinding,
  ProjectRefSchema,
  VoiceChatRefSchema,
  VoiceIdSchema,
  VoicePluginConfigSnapshotSchema,
  VoicePluginPolicyInputSchema,
  VoicePluginPolicySchema,
  VoiceHostPreferencesSchema,
  VOICE_ROUTING_LIMITS,
  effectiveVoicePolicy,
  VoiceRevisionSchema,
  type ProjectRef,
  type VoiceChatRef,
  type VoicePluginConfigSnapshot,
  type VoicePluginPolicyInput,
  type VoiceHostPreferences,
} from '@pi-kit/protocol';
import { z } from 'zod';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { VoiceChatsRepository } from '../db/voice-chats.repository';
import type { VoiceConfigCommit } from '../db/plugin-config.repository';

// Reuse the snapshot's bounded JSON check while keeping revision assignment with the host.
const canonicalConfig = z.pipe(
  VoicePluginConfigSnapshotSchema.in,
  VoicePluginConfigSnapshotSchema.out.omit({ configRevision: true }),
);
const createInput = z.strictObject({
  createId: z.uuid(),
  projectRef: ProjectRefSchema,
  title: VoiceIdSchema,
  config: canonicalConfig,
});
const updateInput = z.strictObject({
  voiceChatRef: VoiceChatRefSchema,
  expectedRevision: VoiceRevisionSchema,
  config: canonicalConfig,
});

interface VisibleVoiceChat {
  voiceChatRef: VoiceChatRef;
  projectRef: ProjectRef;
  title: string;
  createdAt: number;
}

type CreateVoiceChatResult = { kind: 'created' | 'replayed'; chat: VisibleVoiceChat } | { kind: 'idConflict' };

type UpdateVoiceChatConfigResult =
  | { kind: 'updated'; config: VoicePluginConfigSnapshot }
  | { kind: 'revisionConflict'; currentRevision: number }
  | { kind: 'bindingConflict' | 'notFound' };

@Injectable()
export class VoiceChatsService {
  constructor(
    private readonly chats: VoiceChatsRepository,
    private readonly instance: InstanceRepository,
    private readonly meta: MetaRepository,
  ) {}

  ownsProject(ref: ProjectRef): boolean {
    return ProjectRefSchema.parse(ref).instanceId === this.instance.instanceId;
  }

  async create(input: z.output<typeof createInput>, commit?: VoiceConfigCommit): Promise<CreateVoiceChatResult> {
    const { createId, projectRef, title, config } = createInput.parse(input);
    if (projectRef.instanceId !== this.instance.instanceId) throw new Error('The project belongs to another instance.');
    const snapshot = snapshotForWrite(config, 0);
    const result = await this.chats.create(
      {
        ...snapshot,
        id: randomUUID(),
        createId,
        createFingerprint: createFingerprint({ projectRef, title, config }),
        projectCwd: projectRef.cwd,
        title,
        createdAt: Date.now(),
      },
      commit,
    );
    if (result.kind === 'idConflict') return result;
    return { kind: result.kind, chat: this.visible(result.row) };
  }

  async list(projectCwd?: string): Promise<VisibleVoiceChat[]> {
    return (await this.chats.list(projectCwd)).map((row) => this.visible(row));
  }

  async get(ref: VoiceChatRef): Promise<VisibleVoiceChat | undefined> {
    const { instanceId, voiceChatId } = VoiceChatRefSchema.parse(ref);
    if (instanceId !== this.instance.instanceId) return undefined;
    const row = await this.chats.get(voiceChatId);
    return row && this.visible(row);
  }

  async getConfig(ref: VoiceChatRef): Promise<VoicePluginConfigSnapshot | undefined> {
    const { instanceId, voiceChatId } = VoiceChatRefSchema.parse(ref);
    if (instanceId !== this.instance.instanceId) return undefined;
    const row = await this.chats.getConfig(voiceChatId);
    return row && VoicePluginConfigSnapshotSchema.parse(row);
  }

  async updateConfig(
    input: z.output<typeof updateInput>,
    commit?: VoiceConfigCommit,
  ): Promise<UpdateVoiceChatConfigResult> {
    const { voiceChatRef, expectedRevision, config } = updateInput.parse(input);
    const saved = await this.getConfig(voiceChatRef);
    if (!saved) return { kind: 'notFound' };
    if (saved.configRevision !== expectedRevision) {
      return { kind: 'revisionConflict', currentRevision: saved.configRevision };
    }
    if (!hasSameVoicePluginConfigBinding(saved, config)) return { kind: 'bindingConflict' };

    const next = snapshotForWrite({ ...saved, mutableConfig: config.mutableConfig }, expectedRevision + 1);
    if (await this.chats.updateConfig(voiceChatRef.voiceChatId, expectedRevision, next, commit)) {
      return { kind: 'updated', config: next };
    }
    const latest = await this.getConfig(voiceChatRef);
    return latest ? { kind: 'revisionConflict', currentRevision: latest.configRevision } : { kind: 'notFound' };
  }

  async getPluginPolicy(pluginId: string) {
    const stored = await this.meta.getSetting(policyKey(pluginId));
    return stored === undefined ? VoicePluginPolicyInputSchema.parse({}) : VoicePluginPolicySchema.parse(stored);
  }

  async setPluginPolicy(pluginId: string, input: VoicePluginPolicyInput) {
    const policy = VoicePluginPolicyInputSchema.parse(input);
    await this.meta.setSetting(policyKey(pluginId), policy);
    return policy;
  }

  async getRetentionDays(): Promise<number> {
    return (
      VoiceHostPreferencesSchema.shape.retentionDays.parse(await this.meta.getSetting('voice:retentionDays')) ??
      VOICE_ROUTING_LIMITS.inactiveAfterDays
    );
  }

  async setRetentionDays(days: number): Promise<void> {
    await this.meta.setSetting(
      'voice:retentionDays',
      VoiceHostPreferencesSchema.shape.retentionDays.unwrap().parse(days),
    );
  }

  async getHostPreferences(ref: VoiceChatRef): Promise<VoiceHostPreferences> {
    return VoiceHostPreferencesSchema.parse(
      (await this.meta.getSetting(`voice-chat-preferences:${ref.voiceChatId}`)) ?? {},
    );
  }

  async setHostPreferences(ref: VoiceChatRef, preferences: VoiceHostPreferences): Promise<boolean> {
    if (!(await this.get(ref))) return false;
    await this.meta.setSetting(
      `voice-chat-preferences:${ref.voiceChatId}`,
      VoiceHostPreferencesSchema.parse(preferences),
    );
    return true;
  }

  async nextSessionPolicy(ref: VoiceChatRef, pluginId: string) {
    return effectiveVoicePolicy(await this.getPluginPolicy(pluginId), await this.getHostPreferences(ref));
  }

  private visible(row: NonNullable<Awaited<ReturnType<VoiceChatsRepository['get']>>>): VisibleVoiceChat {
    const instanceId = this.instance.instanceId;
    return {
      voiceChatRef: { instanceId, voiceChatId: row.id },
      projectRef: { instanceId, cwd: row.projectCwd },
      title: row.title,
      createdAt: row.createdAt,
    };
  }
}

function snapshotForWrite(
  config: Omit<VoicePluginConfigSnapshot, 'configRevision'>,
  configRevision: number,
): VoicePluginConfigSnapshot {
  // The wire budget includes the revision. Reserve its maximum width at every write.
  const snapshot = VoicePluginConfigSnapshotSchema.parse({ ...config, configRevision: Number.MAX_SAFE_INTEGER });
  return { ...snapshot, configRevision: VoiceRevisionSchema.parse(configRevision) };
}

function policyKey(pluginId: string): string {
  return 'voice-plugin-policy:' + VoicePluginConfigSnapshotSchema.out.shape.pluginId.parse(pluginId);
}

function createFingerprint(input: Omit<z.output<typeof createInput>, 'createId'>): string {
  // The persisted fingerprint keeps the original request identity across edits, including after restart.
  // Sort object keys so equivalent JSON retries match, while preserving array order.
  const json = JSON.stringify(input, (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
  return createHash('sha256').update(json).digest('hex');
}
