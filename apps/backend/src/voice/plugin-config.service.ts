import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  hasSameVoicePluginConfigBinding,
  ProjectRefSchema,
  VoiceChatRefSchema,
  VoiceGenerationSchema,
  VoicePluginConfigCandidateSchema,
  VoicePluginConfigSnapshotSchema,
  VoicePluginConfigValuesSchema,
  VoicePluginIdSchema,
  VoiceRevisionSchema,
  VoiceIdSchema,
  VoiceSettingsFrameMessageSchema,
  VoiceSettingsHostMessageSchema,
  type VoicePluginConfigSnapshot,
  type VoicePluginSecretChanges,
  type VoicePluginSecretStatus,
  type VoiceSettingsHostMessage,
} from '@pi-kit/protocol';
import { z } from 'zod';
import {
  PluginConfigRepository,
  stableConfigJson,
  VoiceConfigConflict,
  type ConfigOperation,
  type CredentialReferences,
  type VoiceConfigCommit,
  type VoiceConfigPlan,
  type VoiceConfigSaveResult,
} from '../db/plugin-config.repository';
import { SecretsService } from '../secrets/secrets.service';
import { VoiceChatsService } from './voice-chats.service';
import { VoicePluginRegistry } from './plugin-registry';

const identity = {
  dialogId: z.uuid(),
  pluginId: VoicePluginIdSchema,
  profileId: VoiceIdSchema,
  configSchemaVersion: VoiceGenerationSchema,
  uiLanguage: z.enum(['en', 'de']),
};
const bindingSchema = z.union([
  z.strictObject({
    ...identity,
    scope: z.literal('voiceChat'),
    mode: z.literal('create'),
    createId: z.uuid(),
    projectRef: ProjectRefSchema,
    title: VoiceIdSchema,
    defaultsRevision: VoiceRevisionSchema.optional(),
  }),
  z.strictObject({
    ...identity,
    scope: z.literal('voiceChat'),
    mode: z.literal('edit'),
    voiceChatRef: VoiceChatRefSchema,
    expectedRevision: VoiceRevisionSchema,
  }),
  z.strictObject({
    ...identity,
    scope: z.literal('pluginDefaults'),
    mode: z.literal('edit'),
    expectedRevision: VoiceRevisionSchema,
  }),
]);
type DialogBinding = z.infer<typeof bindingSchema>;
type InitMessage = Extract<VoiceSettingsHostMessage, { type: 'init' }>;
export interface VoiceConfigDialog {
  readonly dialogId: string;
  readonly settingsResourceId: string;
  readonly init: InitMessage;
}
interface DialogContext {
  token: string;
  secretSlots: readonly string[];
  binding: DialogBinding;
  ownerKey: string;
  baseReferences: CredentialReferences;
  seed?: VoiceConfigPlan['seed'];
  snapshot?: VoicePluginConfigSnapshot;
  init: InitMessage;
}

function defaultsKey(binding: DialogBinding): string {
  return `voice-plugin-defaults:${binding.pluginId}:${binding.profileId}:${binding.configSchemaVersion}`;
}
function values(snapshot: VoicePluginConfigSnapshot) {
  return { profileId: snapshot.profileId, fixedConfig: snapshot.fixedConfig, mutableConfig: snapshot.mutableConfig };
}
function statuses(
  slots: readonly string[],
  refs: CredentialReferences,
  changes: VoicePluginSecretChanges = {},
): VoicePluginSecretStatus {
  return Object.fromEntries(
    slots.map((slot) => [
      slot,
      changes[slot]?.action === 'replace' || (changes[slot]?.action !== 'clear' && refs[slot]) ? 'present' : 'missing',
    ]),
  );
}
function sameFingerprint(left: string, right: string): boolean {
  return (
    /^[0-9a-f]{64}$/.test(left) &&
    /^[0-9a-f]{64}$/.test(right) &&
    timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
  );
}

@Injectable()
export class PluginConfigService {
  private readonly dialogs = new WeakMap<VoiceConfigDialog, DialogContext>();

  constructor(
    private readonly registry: VoicePluginRegistry,
    private readonly chats: VoiceChatsService,
    private readonly repository: PluginConfigRepository,
    private readonly secrets: SecretsService,
  ) {}

  /** Trusted host selection only. Transport adapters must never construct this binding from frame metadata. */
  open(input: unknown): VoiceConfigDialog {
    const binding = bindingSchema.parse(input);
    if (binding.scope === 'voiceChat' && binding.mode === 'create' && !this.chats.ownsProject(binding.projectRef))
      throw new VoiceConfigConflict();
    const installed = this.registry.get(binding.pluginId, binding.profileId, binding.configSchemaVersion);
    if (!installed) throw new Error('The selected plugin is unavailable.');
    let context = this.repository.getDialog(binding.dialogId, binding) as DialogContext | undefined;
    if (!context) {
      const key = defaultsKey(binding);
      let snapshot: VoicePluginConfigSnapshot | undefined;
      let seed: VoiceConfigPlan['seed'];
      let ownerKey: string;
      let baseReferences: CredentialReferences;
      if (binding.scope === 'voiceChat' && binding.mode === 'edit') {
        const chat = this.chats.get(binding.voiceChatRef);
        snapshot = this.chats.getConfig(binding.voiceChatRef);
        const owner = this.repository.getChatOwner(binding.voiceChatRef.voiceChatId);
        if (
          !chat ||
          !snapshot ||
          !owner ||
          snapshot.pluginId !== binding.pluginId ||
          snapshot.profileId !== binding.profileId ||
          snapshot.configSchemaVersion !== binding.configSchemaVersion
        )
          throw new VoiceConfigConflict();
        ownerKey = owner;
        baseReferences = this.repository.getReferences(owner);
      } else if (binding.scope === 'pluginDefaults') {
        snapshot = this.repository.getDefaults(key);
        ownerKey = key;
        baseReferences = this.repository.getReferences(key);
      } else {
        ownerKey = 'voice-chat:' + binding.createId;
        baseReferences = {};
        if (binding.defaultsRevision !== undefined) {
          snapshot = this.repository.getDefaults(key);
          if (!snapshot || snapshot.configRevision !== binding.defaultsRevision) throw new VoiceConfigConflict();
          seed = { key, revision: binding.defaultsRevision, ownerKey: key };
          baseReferences = this.repository.getReferences(key);
        }
      }
      if (snapshot) snapshot = VoicePluginConfigSnapshotSchema.parse(snapshot);
      if (Object.keys(baseReferences).some((slot) => !installed.profile.secretSlots.includes(slot)))
        throw new VoiceConfigConflict();
      const payload = {
        pluginId: binding.pluginId,
        uiLanguage: binding.uiLanguage,
        configSchemaVersion: binding.configSchemaVersion,
        immutablePaths: binding.scope === 'voiceChat' && binding.mode === 'edit' ? ['/fixedConfig', '/profileId'] : [],
        secretStatus: statuses(installed.profile.secretSlots, baseReferences),
        capabilities: ['secretChanges'],
        scope: binding.scope,
        mode: binding.mode,
        ...('expectedRevision' in binding ? { expectedRevision: binding.expectedRevision } : {}),
        values: snapshot ? values(snapshot) : { profileId: binding.profileId },
      };
      const init = VoiceSettingsHostMessageSchema.parse({
        v: 1,
        dialogId: binding.dialogId,
        messageId: randomUUID(),
        type: 'init',
        payload,
      }) as InitMessage;
      const pending: DialogContext = {
        token: randomUUID(),
        secretSlots: [...installed.profile.secretSlots],
        binding,
        ownerKey,
        baseReferences,
        ...(seed ? { seed } : {}),
        ...(snapshot ? { snapshot } : {}),
        init,
      };
      context = this.repository.putDialog(binding.dialogId, binding, pending) as DialogContext;
    }
    if (
      stableConfigJson([...context.secretSlots].sort()) !== stableConfigJson([...installed.profile.secretSlots].sort())
    )
      throw new VoiceConfigConflict();
    // The handle identity is an additional in-process boundary; a copied frame object is not a host dialog.
    const dialog = Object.freeze({
      dialogId: binding.dialogId,
      settingsResourceId: installed.manifest.settingsResourceId,
      init: structuredClone(context.init),
    });
    this.dialogs.set(dialog, context);
    return dialog;
  }

  /** Host-only restoration input, with no replacement values or provider accounts. */
  binding(dialog: VoiceConfigDialog): DialogBinding {
    const context = this.dialogs.get(dialog);
    if (!context) throw new VoiceConfigConflict();
    return structuredClone(context.binding);
  }

  close(dialog: VoiceConfigDialog): void {
    const context = this.dialogs.get(dialog);
    if (!context) return;
    this.repository.closeDialog(context.binding.dialogId, context.token);
    this.dialogs.delete(dialog);
  }

  /** Host-selected retention cutoff; operation receipts survive abandoned-dialog cleanup. */
  discardDialogsBefore(timestamp: number): void {
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('Invalid dialog retention cutoff.');
    this.repository.discardDialogsBefore(timestamp);
  }

  async save(dialog: VoiceConfigDialog, input: unknown): Promise<VoiceConfigSaveResult> {
    try {
      return await this.saveBound(dialog, input);
    } catch {
      return this.failure(this.dialogs.get(dialog)?.binding.dialogId ?? randomUUID(), 'STORAGE_FAILED');
    }
  }

  private async saveBound(dialog: VoiceConfigDialog, input: unknown): Promise<VoiceConfigSaveResult> {
    const context = this.dialogs.get(dialog);
    const parsed = VoiceSettingsFrameMessageSchema.safeParse(input);
    if (
      !context ||
      !this.repository.dialogActive(context.binding.dialogId, context.token) ||
      !parsed.success ||
      parsed.data.type !== 'candidate' ||
      parsed.data.dialogId !== context.binding.dialogId
    )
      return this.failure(context?.binding.dialogId ?? randomUUID(), 'INVALID_ARGUMENT');
    const message = parsed.data;
    const binding = context.binding;
    const installed = this.registry.get(binding.pluginId, binding.profileId, binding.configSchemaVersion);
    if (!installed) return this.failure(binding.dialogId, 'PLUGIN_UNAVAILABLE');
    const changes = message.payload.secretChanges;
    const slots = installed.profile.secretSlots;
    if (stableConfigJson([...context.secretSlots].sort()) !== stableConfigJson([...slots].sort()))
      return this.failure(binding.dialogId, 'REVISION_CONFLICT');
    if (Object.keys(changes).length !== slots.length || slots.some((slot) => !Object.hasOwn(changes, slot)))
      return this.failure(binding.dialogId, 'INVALID_ARGUMENT');
    const candidate = VoicePluginConfigCandidateSchema.parse(message.payload.config);
    if (candidate.profileId !== binding.profileId) return this.failure(binding.dialogId, 'INVALID_ARGUMENT');
    let commit: VoiceConfigCommit | undefined;
    try {
      const identityRequest = {
        binding,
        allowedSecretSlots: [...context.secretSlots].sort(),
        payload: message.payload,
      };
      let operation = this.repository.getOperation(message.messageId);
      if (operation) {
        if (!(await this.matches(operation, identityRequest))) return this.failure(binding.dialogId, 'ID_CONFLICT');
        this.requireActiveDialog(context);
        if (operation.result) return operation.result;
      } else {
        if (binding.scope === 'voiceChat' && binding.mode === 'edit') {
          const saved = this.chats.getConfig(binding.voiceChatRef);
          if (!saved || saved.configRevision !== binding.expectedRevision) throw new VoiceConfigConflict();
          // Compare the supplied fixed part before a plugin could fill omitted values with new defaults.
          if (
            !candidate.fixedConfig ||
            !hasSameVoicePluginConfigBinding(saved, {
              ...candidate,
              mutableConfig: candidate.mutableConfig ?? {},
              fixedConfig: candidate.fixedConfig,
              pluginId: binding.pluginId,
              configSchemaVersion: binding.configSchemaVersion,
            })
          )
            throw new VoiceConfigConflict();
        }
        const status = statuses(slots, context.baseReferences, changes);
        let canonical;
        try {
          const normalized = installed.profile.normalize(candidate, status);
          canonical = VoicePluginConfigValuesSchema.parse(installed.profile.canonicalSchema.parse(normalized));
          // A canonical schema checks, rather than quietly stripping fields or supplying another default pass.
          if (stableConfigJson(normalized) !== stableConfigJson(canonical)) throw new Error();
          if (canonical.profileId !== binding.profileId) throw new Error();
          for (const change of Object.values(changes)) {
            if (change.action === 'replace' && containsCredential(canonical, change.value)) throw new Error();
          }
        } catch {
          return this.failure(binding.dialogId, 'INVALID_ARGUMENT');
        }
        const isChatEdit = binding.scope === 'voiceChat' && binding.mode === 'edit';
        if (
          isChatEdit &&
          (!context.snapshot ||
            !hasSameVoicePluginConfigBinding(context.snapshot, {
              ...canonical,
              pluginId: binding.pluginId,
              configSchemaVersion: binding.configSchemaVersion,
            }))
        )
          throw new VoiceConfigConflict();
        const revision = 'expectedRevision' in binding ? binding.expectedRevision + 1 : 0;
        const config = VoicePluginConfigSnapshotSchema.parse({
          ...canonical,
          pluginId: binding.pluginId,
          configSchemaVersion: binding.configSchemaVersion,
          configRevision: Number.MAX_SAFE_INTEGER,
          provenance:
            isChatEdit && context.snapshot
              ? context.snapshot.provenance
              : { pluginVersion: installed.manifest.pluginVersion },
        });
        config.configRevision = VoiceRevisionSchema.parse(revision);
        const reply = VoiceSettingsHostMessageSchema.parse({
          v: 1,
          dialogId: binding.dialogId,
          messageId: message.messageId,
          type: 'saved',
          payload: { revision, canonicalValues: canonical, secretStatus: status },
        });
        const plan: VoiceConfigPlan = {
          dialog: { id: binding.dialogId, token: context.token },
          ownerKey: context.ownerKey,
          config,
          actions: Object.fromEntries(Object.entries(changes).map(([slot, change]) => [slot, change.action])),
          baseReferences: context.baseReferences,
          ...(context.seed ? { seed: context.seed } : {}),
          reply,
          ...(binding.scope === 'voiceChat'
            ? {
                instanceId: binding.mode === 'create' ? binding.projectRef.instanceId : binding.voiceChatRef.instanceId,
              }
            : {}),
        };
        operation = await this.claim(
          message.messageId,
          identityRequest,
          plan,
          Object.values(changes).some((change) => change.action === 'replace'),
        );
        if (!(await this.matches(operation, identityRequest))) return this.failure(binding.dialogId, 'ID_CONFLICT');
        this.requireActiveDialog(context);
        if (operation.result) return operation.result;
      }
      if (!operation.plan) throw new VoiceConfigConflict();
      const attempt = this.repository.beginAttempt(operation.id);
      commit = attempt.commit;
      for (const [slot, account] of Object.entries(attempt.accounts)) {
        this.requireActiveDialog(context);
        const change = changes[slot];
        if (change.action !== 'replace') throw new VoiceConfigConflict();
        await this.secrets.writeVoiceVersion(account, change.value);
        this.repository.readyCredential(commit, account);
      }
      const config = operation.plan.config;
      if (binding.scope === 'pluginDefaults') {
        this.repository.saveDefaults(defaultsKey(binding), binding.expectedRevision, config, commit);
      } else if (binding.mode === 'create') {
        const { configRevision: _revision, ...canonical } = config;
        const result = this.chats.create(
          { createId: binding.createId, projectRef: binding.projectRef, title: binding.title, config: canonical },
          commit,
        );
        if (result.kind !== 'created') throw new VoiceConfigConflict();
      } else {
        const { configRevision: _revision, ...canonical } = config;
        const result = this.chats.updateConfig(
          { voiceChatRef: binding.voiceChatRef, expectedRevision: binding.expectedRevision, config: canonical },
          commit,
        );
        if (result.kind !== 'updated') throw new VoiceConfigConflict();
      }
      const completed = this.repository.getOperation(operation.id)?.result;
      if (!completed) throw new VoiceConfigConflict();
      return completed;
    } catch (error) {
      if (commit) {
        try {
          this.repository.abandon(commit);
        } catch {
          /* Durable pending accounts remain recoverable. */
        }
      }
      return this.failure(
        binding.dialogId,
        error instanceof VoiceConfigConflict ? 'REVISION_CONFLICT' : 'STORAGE_FAILED',
      );
    }
  }

  private async claim(
    id: string,
    input: unknown,
    plan: VoiceConfigPlan,
    replacements: boolean,
  ): Promise<ConfigOperation> {
    if (!replacements) return this.repository.claim(id, digest(input), undefined, plan);
    const account = this.repository.reserveIdentity(id);
    try {
      const key = randomBytes(32).toString('hex');
      await this.secrets.writeVoiceVersion(account, key);
      this.repository.readyIdentity(account);
      return this.repository.claim(id, mac(input, key), account, plan);
    } catch (error) {
      this.repository.retireIdentity(account);
      throw error;
    }
  }

  private requireActiveDialog(context: DialogContext): void {
    if (!this.repository.dialogActive(context.binding.dialogId, context.token)) throw new VoiceConfigConflict();
  }

  private async matches(operation: ConfigOperation, input: unknown): Promise<boolean> {
    const fingerprint = operation.identityAccount
      ? mac(input, await this.secrets.readVoiceIdentityKey(operation.identityAccount))
      : digest(input);
    return sameFingerprint(operation.fingerprint, fingerprint);
  }

  /** Explicit recovery/maintenance; tombstones stay retryable after partial deletion or a delayed old write. */
  async cleanup(recover = false): Promise<{ pending: number }> {
    if (recover) this.repository.recover();
    let pending = 0;
    for (const account of this.repository.claimCleanup()) {
      try {
        await this.secrets.deleteVoiceVersion(account);
      } catch {
        pending++;
      }
    }
    return { pending };
  }

  private failure(
    dialogId: string,
    code: 'INVALID_ARGUMENT' | 'PLUGIN_UNAVAILABLE' | 'ID_CONFLICT' | 'REVISION_CONFLICT' | 'STORAGE_FAILED',
  ): VoiceConfigSaveResult {
    const messages = {
      INVALID_ARGUMENT: 'The plugin configuration is invalid.',
      PLUGIN_UNAVAILABLE: 'The selected plugin is unavailable.',
      ID_CONFLICT: 'This save identifier belongs to a different request.',
      REVISION_CONFLICT: 'The configuration changed. Reopen settings and retry.',
      STORAGE_FAILED: 'The configuration could not be saved securely.',
    };
    return {
      reply: VoiceSettingsHostMessageSchema.parse({
        v: 1,
        dialogId,
        messageId: randomUUID(),
        type: 'saveFailed',
        payload: { code, message: messages[code] },
      }),
    };
  }
}

function digest(value: unknown): string {
  return createHash('sha256').update(stableConfigJson(value)).digest('hex');
}
function mac(value: unknown, key: string): string {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(stableConfigJson(value)).digest('hex');
}
function containsCredential(value: unknown, secret: string): boolean {
  if (typeof value === 'string') return value.includes(secret);
  if (Array.isArray(value)) return value.some((item) => containsCredential(item, secret));
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.entries(value).some(([key, item]) => key.includes(secret) || containsCredential(item, secret))
  );
}
