import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Injectable, Logger } from '@nestjs/common';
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
  type VoicePluginConfigCandidate,
  type VoicePluginConfigSnapshot,
  type VoicePluginConfigValues,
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
  type VoiceCleanupCursor,
} from '../db/plugin-config.repository';
import { SecretsService } from '../secrets/secrets.service';
import { VoiceChatsService } from './voice-chats.service';
import { VoicePluginRegistry, type VoiceProfileValidator } from './plugin-registry';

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

export interface VoiceCleanupResult {
  attempted: number;
  pending: number;
  failed: number;
  inFlight: number;
  saturated: boolean;
  stopped: boolean;
  hasMore: boolean;
}
interface NativeDeletion {
  state: 'pending' | 'deleted' | 'failed';
}
// Unresolved native calls outlive a stopped service instance; the capacity limit belongs to this process.
const nativeDeletions = new Map<string, NativeDeletion>();
const deletionWaiters = new Set<() => void>();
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

export function defaultsKey(binding: Pick<DialogBinding, 'pluginId' | 'profileId' | 'configSchemaVersion'>): string {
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
function normalize(
  profile: VoiceProfileValidator,
  candidate: VoicePluginConfigCandidate,
  status: VoicePluginSecretStatus,
  uiLanguage: string,
): VoicePluginConfigValues {
  const normalized = profile.normalize(candidate, status, { uiLanguage });
  const canonical = VoicePluginConfigValuesSchema.parse(profile.canonicalSchema.parse(normalized));
  if (stableConfigJson(normalized) !== stableConfigJson(canonical) || canonical.profileId !== profile.profileId)
    throw new Error('Invalid canonical profile configuration.');
  return canonical;
}

function projectDefaults(
  profile: VoiceProfileValidator,
  candidate: VoicePluginConfigCandidate,
  canonical: VoicePluginConfigValues,
  status: VoicePluginSecretStatus,
  uiLanguage: string,
): VoicePluginConfigCandidate | undefined {
  if (!profile.projectDefaults) return undefined;
  const projected = VoicePluginConfigCandidateSchema.parse(profile.projectDefaults(candidate, canonical));
  if (
    projected.profileId !== profile.profileId ||
    stableConfigJson(normalize(profile, projected, status, uiLanguage)) !== stableConfigJson(canonical)
  )
    throw new Error('Invalid profile default values.');
  return projected;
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
  private readonly logger = new Logger(PluginConfigService.name);
  private readonly dialogs = new WeakMap<VoiceConfigDialog, DialogContext>();
  private stopping = false;
  private cleanupCursor: VoiceCleanupCursor = {};
  private cleanupPass?: Promise<VoiceCleanupResult>;
  private cleanupWake?: () => void;

  constructor(
    private readonly registry: VoicePluginRegistry,
    private readonly chats: VoiceChatsService,
    private readonly repository: PluginConfigRepository,
    private readonly secrets: SecretsService,
  ) {}

  async initializeDefaults(): Promise<void> {
    for (const identity of this.registry.listProfiles()) {
      try {
        const key = defaultsKey(identity);
        if (await this.repository.hasDefaults(key)) continue;
        const installed = this.registry.get(identity.pluginId, identity.profileId, identity.configSchemaVersion);
        if (!installed) continue;
        const { profile, manifest } = installed;
        if (!profile.builtInDefaults) continue;
        const candidate = VoicePluginConfigCandidateSchema.parse(profile.builtInDefaults());
        const status = statuses(profile.secretSlots, {});
        const canonical = normalize(profile, candidate, status, 'en');
        const config = VoicePluginConfigSnapshotSchema.parse({
          ...identity,
          ...canonical,
          configRevision: 1,
          provenance: { pluginVersion: manifest.pluginVersion },
        });
        await this.repository.initializeDefaults(
          key,
          config,
          projectDefaults(profile, candidate, canonical, status, 'en'),
        );
      } catch {
        const { pluginId, profileId, configSchemaVersion } = identity;
        this.logger.warn(
          `Could not initialize defaults for voice profile ${pluginId}/${profileId} v${configSchemaVersion}.`,
        );
      }
    }
  }

  /** Trusted host selection only. Transport adapters must never construct this binding from frame metadata. */
  async open(input: unknown): Promise<VoiceConfigDialog> {
    this.requireRunning();
    const binding = bindingSchema.parse(input);
    if (binding.scope === 'voiceChat' && binding.mode === 'create' && !this.chats.ownsProject(binding.projectRef))
      throw new VoiceConfigConflict();
    const installed = this.registry.get(binding.pluginId, binding.profileId, binding.configSchemaVersion);
    if (!installed) throw new Error('The selected plugin is unavailable.');
    let context = (await this.repository.getDialog(binding.dialogId, binding)) as DialogContext | undefined;
    if (!context) {
      const key = defaultsKey(binding);
      let snapshot: VoicePluginConfigSnapshot | undefined;
      let editorValues: VoicePluginConfigCandidate | undefined;
      let seed: VoiceConfigPlan['seed'];
      let ownerKey: string;
      let baseReferences: CredentialReferences;
      if (binding.scope === 'voiceChat' && binding.mode === 'edit') {
        const chat = await this.chats.get(binding.voiceChatRef);
        snapshot = await this.chats.getConfig(binding.voiceChatRef);
        const owner = await this.repository.getChatOwner(binding.voiceChatRef.voiceChatId);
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
        baseReferences = await this.repository.getReferences(owner);
      } else if (binding.scope === 'pluginDefaults') {
        const defaults = await this.repository.getProfileDefaults(key);
        snapshot = defaults?.snapshot;
        editorValues = defaults?.values;
        ownerKey = key;
        baseReferences = await this.repository.getReferences(key);
      } else {
        ownerKey = 'voice-chat:' + binding.createId;
        baseReferences = {};
        if (binding.defaultsRevision !== undefined) {
          const defaults = await this.repository.getProfileDefaults(key);
          snapshot = defaults?.snapshot;
          if (!snapshot || snapshot.configRevision !== binding.defaultsRevision) throw new VoiceConfigConflict();
          seed = { key, revision: binding.defaultsRevision, ownerKey: key };
          baseReferences = await this.repository.getReferences(key);
          if (defaults?.values)
            editorValues = normalize(
              installed.profile,
              defaults.values,
              statuses(installed.profile.secretSlots, baseReferences),
              binding.uiLanguage,
            );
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
        values: editorValues ?? (snapshot ? values(snapshot) : { profileId: binding.profileId }),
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
      context = (await this.repository.putDialog(binding.dialogId, binding, pending)) as DialogContext;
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
    this.requireRunning();
    const context = this.dialogs.get(dialog);
    if (!context) throw new VoiceConfigConflict();
    return structuredClone(context.binding);
  }

  async close(dialog: VoiceConfigDialog): Promise<void> {
    const context = this.dialogs.get(dialog);
    if (!context) return;
    // The lifecycle owner must durably close handles before quiesce; after it, close only drops memory.
    if (!this.stopping) await this.repository.closeDialog(context.binding.dialogId, context.token);
    this.dialogs.delete(dialog);
  }

  /** Host-selected retention cutoff; operation receipts survive abandoned-dialog cleanup. */
  async discardDialogsBefore(timestamp: number): Promise<void> {
    this.requireRunning();
    if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('Invalid dialog retention cutoff.');
    await this.repository.discardDialogsBefore(timestamp);
  }

  async save(dialog: VoiceConfigDialog, input: unknown): Promise<VoiceConfigSaveResult> {
    try {
      return await this.saveBound(dialog, input);
    } catch {
      return this.failure(this.dialogs.get(dialog)?.binding.dialogId ?? randomUUID(), 'STORAGE_FAILED');
    }
  }

  private async saveBound(dialog: VoiceConfigDialog, input: unknown): Promise<VoiceConfigSaveResult> {
    this.requireRunning();
    const context = this.dialogs.get(dialog);
    const parsed = VoiceSettingsFrameMessageSchema.safeParse(input);
    if (
      !context ||
      !(await this.repository.dialogActive(context.binding.dialogId, context.token)) ||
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
      let operation = await this.repository.getOperation(message.messageId);
      if (operation) {
        if (!(await this.matches(operation, identityRequest))) return this.failure(binding.dialogId, 'ID_CONFLICT');
        await this.requireActiveDialog(context);
        if (operation.result) return operation.result;
      } else {
        if (binding.scope === 'voiceChat' && binding.mode === 'edit') {
          const saved = await this.chats.getConfig(binding.voiceChatRef);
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
        const missing = slots.filter((slot) => {
          const change = changes[slot];
          if (change.action === 'replace' && !change.value.trim()) return true;
          return (
            binding.scope === 'voiceChat' &&
            binding.mode === 'create' &&
            installed.profile.requiredSecretSlots?.includes(slot) &&
            status[slot] === 'missing'
          );
        });
        if (missing.length)
          return {
            reply: VoiceSettingsHostMessageSchema.parse({
              v: 1,
              dialogId: binding.dialogId,
              messageId: message.messageId,
              type: 'validationFailed',
              payload: {
                fieldErrors: missing.map((slot) => ({
                  path: '/secretChanges/' + slot,
                  code: 'REQUIRED_CREDENTIAL',
                  message: 'Enter the required credential or keep a saved credential.',
                })),
              },
            }),
          };
        let canonical: VoicePluginConfigValues;
        let defaultsValues: VoicePluginConfigCandidate | undefined;
        try {
          canonical = normalize(installed.profile, candidate, status, binding.uiLanguage);
          if (binding.scope === 'pluginDefaults')
            defaultsValues = projectDefaults(installed.profile, candidate, canonical, status, binding.uiLanguage);
          for (const change of Object.values(changes)) {
            if (
              change.action === 'replace' &&
              (containsCredential(canonical, change.value) || containsCredential(defaultsValues, change.value))
            )
              throw new Error();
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
          ...(defaultsValues ? { defaultsValues } : {}),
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
        this.requireRunning();
        if (!(await this.matches(operation, identityRequest))) return this.failure(binding.dialogId, 'ID_CONFLICT');
        await this.requireActiveDialog(context);
        if (operation.result) return operation.result;
      }
      if (!operation.plan) throw new VoiceConfigConflict();
      const attempt = await this.repository.beginAttempt(operation.id);
      commit = attempt.commit;
      for (const [slot, account] of Object.entries(attempt.accounts)) {
        await this.requireActiveDialog(context);
        const change = changes[slot];
        if (change.action !== 'replace') throw new VoiceConfigConflict();
        await this.secrets.writeVoiceVersion(account, change.value);
        this.requireRunning();
        await this.repository.readyCredential(commit, account);
      }
      const config = operation.plan.config;
      if (binding.scope === 'pluginDefaults') {
        await this.repository.saveDefaults(
          defaultsKey(binding),
          binding.expectedRevision,
          config,
          commit,
          operation.plan.defaultsValues,
        );
      } else if (binding.mode === 'create') {
        const { configRevision: _revision, ...canonical } = config;
        const result = await this.chats.create(
          { createId: binding.createId, projectRef: binding.projectRef, title: binding.title, config: canonical },
          commit,
        );
        if (result.kind !== 'created') throw new VoiceConfigConflict();
      } else {
        const { configRevision: _revision, ...canonical } = config;
        const result = await this.chats.updateConfig(
          { voiceChatRef: binding.voiceChatRef, expectedRevision: binding.expectedRevision, config: canonical },
          commit,
        );
        if (result.kind !== 'updated') throw new VoiceConfigConflict();
      }
      const completed = (await this.repository.getOperation(operation.id))?.result;
      if (!completed) throw new VoiceConfigConflict();
      return completed;
    } catch (error) {
      if (commit && !this.stopping) {
        try {
          await this.repository.abandon(commit);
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
    this.requireRunning();
    if (!replacements) return await this.repository.claim(id, digest(input), undefined, plan);
    const account = await this.repository.reserveIdentity(id);
    try {
      const key = randomBytes(32).toString('hex');
      await this.secrets.writeVoiceVersion(account, key);
      this.requireRunning();
      await this.repository.readyIdentity(account);
      return await this.repository.claim(id, mac(input, key), account, plan);
    } catch (error) {
      if (!this.stopping) await this.repository.retireIdentity(account);
      throw error;
    }
  }

  private async requireActiveDialog(context: DialogContext): Promise<void> {
    this.requireRunning();
    if (!(await this.repository.dialogActive(context.binding.dialogId, context.token))) throw new VoiceConfigConflict();
  }

  private async matches(operation: ConfigOperation, input: unknown): Promise<boolean> {
    this.requireRunning();
    const fingerprint = operation.identityAccount
      ? mac(input, await this.secrets.readVoiceIdentityKey(operation.identityAccount))
      : digest(input);
    this.requireRunning();
    return sameFingerprint(operation.fingerprint, fingerprint);
  }

  /** Startup recovery is awaited and durable, and never initiates native credential operations. */
  async recover(): Promise<void> {
    this.requireRunning();
    await this.repository.recover();
  }

  /** One-way fence. Close host handles first; after return no continuation may access the database. */
  quiesce(): void {
    this.stopping = true;
    this.cleanupWake?.();
  }

  private requireRunning(): void {
    if (this.stopping) throw new Error('Plugin configuration is stopping.');
  }

  /** Compatibility wrapper: one bounded maintenance pass, not a promise to drain all tombstones. */
  async cleanup(recover = false): Promise<VoiceCleanupResult> {
    if (recover) await this.recover();
    return await this.cleanupBatch();
  }

  /** waitMs bounds asynchronous waiting/admission; JavaScript cannot preempt a synchronous native store call. */
  async cleanupBatch(options: { limit?: number; waitMs?: number } = {}): Promise<VoiceCleanupResult> {
    this.requireRunning();
    const { limit = 32, waitMs = 250 } = options;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 32 ||
      !Number.isSafeInteger(waitMs) ||
      waitMs < 1 ||
      waitMs > 1000
    )
      throw new Error('Invalid cleanup budget.');
    if (this.cleanupPass) return this.cleanupPass;
    const pending = this.runCleanupBatch(limit, waitMs);
    this.cleanupPass = pending;
    try {
      return await pending;
    } finally {
      if (this.cleanupPass === pending) this.cleanupPass = undefined;
    }
  }

  private async runCleanupBatch(limit: number, waitMs: number): Promise<VoiceCleanupResult> {
    const deadline = performance.now() + waitMs;
    const page = await this.repository.claimCleanupBatch(this.cleanupCursor, limit);
    this.requireRunning();
    this.cleanupCursor.operationAfter = page.operationAfter;
    const selected = new Map<string, NativeDeletion>();
    let index = 0;
    let attempted = 0;
    while (!this.stopping && performance.now() < deadline) {
      while (index < page.accounts.length && !this.stopping && performance.now() < deadline) {
        const account = page.accounts[index];
        const existing = nativeDeletions.get(account);
        if (existing) selected.set(account, existing);
        else {
          if (nativeDeletions.size >= 4) break;
          const record: NativeDeletion = { state: 'pending' };
          selected.set(account, record);
          nativeDeletions.set(account, record);
          attempted++;
          // Completion callbacks own memory only, including after quiesce/database shutdown.
          void this.secrets.deleteVoiceVersion(account).then(
            () => this.finishDeletion(account, record, 'deleted'),
            () => this.finishDeletion(account, record, 'failed'),
          );
        }
        this.cleanupCursor.accountAfter = account;
        index++;
      }
      const unresolved = [...selected.values()].some((record) => record.state === 'pending');
      if (index === page.accounts.length && !unresolved) break;
      if (this.stopping || performance.now() >= deadline) break;
      await this.waitForCleanupChange(deadline);
    }
    if (index === page.accounts.length && !page.hasMoreAccounts) this.cleanupCursor.accountAfter = undefined;
    const records = [...selected.values()];
    return {
      attempted,
      pending: page.accounts.length - records.filter((record) => record.state === 'deleted').length,
      failed: records.filter((record) => record.state === 'failed').length,
      inFlight: nativeDeletions.size,
      saturated: nativeDeletions.size >= 4,
      stopped: this.stopping,
      hasMore: index < page.accounts.length || page.hasMoreAccounts || page.hasMoreOperations,
    };
  }

  private finishDeletion(account: string, record: NativeDeletion, state: 'deleted' | 'failed'): void {
    record.state = state;
    nativeDeletions.delete(account);
    for (const wake of deletionWaiters) wake();
  }

  private waitForCleanupChange(deadline: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        deletionWaiters.delete(wake);
        if (this.cleanupWake === wake) this.cleanupWake = undefined;
        resolve();
      };
      const timer = setTimeout(wake, Math.max(0, deadline - performance.now()));
      this.cleanupWake = wake;
      deletionWaiters.add(wake);
    });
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
