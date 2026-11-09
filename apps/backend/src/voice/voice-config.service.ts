import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  VoiceConfigClosedSchema,
  VoiceConfigHandleSchema,
  VoiceConfigOpenedSchema,
  VoiceConfigOpenSchema,
  VoiceConfigSavedSchema,
  VoiceConfigSaveSchema,
  VoiceSettingsFrameMessageSchema,
  VoiceSettingsHostMessageSchema,
  type ProjectRef,
  type VoiceConfigHandle,
  type VoiceConfigOpened,
  type VoiceConfigOpen,
  type VoiceConfigSaved,
  type VoiceConfigSave,
} from '@pi-kit/protocol';
import { InstanceRepository } from '../db/instance.repository';
import { MetaRepository } from '../db/meta.repository';
import { PluginConfigRepository, stableConfigJson } from '../db/plugin-config.repository';
import { VoiceSettingsAssets } from '../voice-settings/voice-settings-assets';
import { PluginConfigService, type VoiceConfigDialog } from './plugin-config.service';
import { VoicePluginRegistry } from './plugin-registry';
import { VoiceChatsService } from './voice-chats.service';

const MAX_HANDLES = 64;
const MAX_OPERATIONS = 128;
const HANDLE_LIFETIME_MS = 30 * 60_000;
const MAINTENANCE_MS = 60_000;
const DRAIN_MS = 1000;
type Binding = ReturnType<PluginConfigService['binding']>;
interface Editor {
  dialog: VoiceConfigDialog;
  binding: Binding;
  expiresAt: number;
  closed: boolean;
  operations: Set<string>;
  active?: { id: string; fingerprint: string; promise: Promise<VoiceConfigSaved> };
  completed?: VoiceConfigSaved;
}

/** Authenticated local host orchestration. Frame metadata never selects the durable binding. */
@Injectable()
export class VoiceConfigService implements OnModuleInit, OnModuleDestroy {
  private readonly editors = new Map<string, Editor>();
  private readonly fingerprintKey = randomBytes(32);
  private ready = false;
  private timer?: ReturnType<typeof setInterval>;
  private maintenance?: Promise<void>;

  constructor(
    private readonly config: PluginConfigService,
    private readonly chats: VoiceChatsService,
    private readonly registry: VoicePluginRegistry,
    private readonly assets: VoiceSettingsAssets,
    private readonly repository: PluginConfigRepository,
    private readonly instance: InstanceRepository,
    private readonly meta: MetaRepository,
  ) {}

  onModuleInit(): void {
    this.config.recover();
    this.ready = true;
    this.timer = setInterval(() => void this.maintain(), MAINTENANCE_MS);
    this.timer.unref();
    void this.maintain();
  }

  async onModuleDestroy(): Promise<void> {
    this.ready = false;
    clearInterval(this.timer);
    // Durable fencing precedes the process-local fence and the bounded asynchronous drain.
    for (const editor of this.editors.values()) {
      try {
        this.closeEditor(editor);
      } catch {
        // A storage failure must not prevent the process-local fence before database shutdown.
        editor.closed = true;
      }
    }
    this.config.quiesce();
    const pending = [...this.editors.values()].flatMap((editor) => (editor.active ? [editor.active.promise] : []));
    await boundedDrain(Promise.allSettled([...pending, ...(this.maintenance ? [this.maintenance] : [])]));
    this.editors.clear();
  }

  open(input: VoiceConfigOpen): VoiceConfigOpened {
    this.requireReady();
    const selected = VoiceConfigOpenSchema.parse(input);
    this.expire();
    if (this.editors.size >= MAX_HANDLES)
      throw new ServiceUnavailableException('Close another configuration editor first.');
    const common = { dialogId: randomUUID(), uiLanguage: selected.uiLanguage };
    let binding: Binding;
    if (selected.kind === 'edit') {
      const chat = this.chats.get(selected.voiceChatRef);
      const snapshot = this.chats.getConfig(selected.voiceChatRef);
      if (!chat || !snapshot) throw new NotFoundException();
      this.requireProject(chat.projectRef);
      binding = {
        ...common,
        scope: 'voiceChat',
        mode: 'edit',
        voiceChatRef: chat.voiceChatRef,
        pluginId: snapshot.pluginId,
        profileId: snapshot.profileId,
        configSchemaVersion: snapshot.configSchemaVersion,
        expectedRevision: snapshot.configRevision,
      };
    } else {
      const { pluginId, profileId, configSchemaVersion } = selected;
      const identity = { ...common, pluginId, profileId, configSchemaVersion };
      const defaults = this.repository.getDefaults(
        `voice-plugin-defaults:${pluginId}:${profileId}:${configSchemaVersion}`,
      );
      if (selected.kind === 'create') {
        this.requireProject(selected.projectRef);
        if (selected.useDefaults && !defaults) throw new NotFoundException('Save plugin defaults first.');
        binding = {
          ...identity,
          scope: 'voiceChat',
          mode: 'create',
          createId: randomUUID(),
          projectRef: selected.projectRef,
          title: selected.title,
          ...(selected.useDefaults && defaults ? { defaultsRevision: defaults.configRevision } : {}),
        };
      } else {
        if (selected.instanceId !== this.instance.instanceId) throw new NotFoundException();
        binding = {
          ...identity,
          scope: 'pluginDefaults',
          mode: 'edit',
          expectedRevision: defaults?.configRevision ?? 0,
        };
      }
    }
    this.requirePlugin(binding);
    const dialog = this.config.open(binding);
    const handle = randomBytes(32).toString('hex');
    const editor: Editor = {
      dialog,
      binding: this.config.binding(dialog),
      expiresAt: Date.now() + HANDLE_LIFETIME_MS,
      closed: false,
      operations: new Set(),
    };
    this.editors.set(handle, editor);
    return this.view(handle, editor);
  }

  restore(input: VoiceConfigHandle): VoiceConfigOpened {
    const { handle } = VoiceConfigHandleSchema.parse(input);
    return this.view(handle, this.authorize(handle));
  }

  async save(input: VoiceConfigSave): Promise<VoiceConfigSaved> {
    const request = VoiceConfigSaveSchema.parse(input);
    const editor = this.authorize(request.handle);
    // The pinned C-P parser owns the whole-frame byte/depth budget, including the exact host envelope.
    const wrapped = VoiceSettingsFrameMessageSchema.safeParse({
      v: 1,
      dialogId: editor.dialog.dialogId,
      messageId: request.operationId,
      type: 'candidate',
      payload: request.candidate,
    });
    if (!wrapped.success) throw new BadRequestException('The candidate exceeds the settings frame bounds.');
    const message = wrapped.data;
    const fingerprint = createHmac('sha256', this.fingerprintKey)
      .update(stableConfigJson(request.candidate))
      .digest('hex');
    if (editor.active) {
      if (editor.active.id !== request.operationId || editor.active.fingerprint !== fingerprint)
        throw new ConflictException();
      return editor.active.promise;
    }
    if (editor.completed && editor.completed.operationId !== request.operationId)
      throw new ConflictException('This editor already saved.');
    if (!editor.operations.has(request.operationId) && editor.operations.size >= MAX_OPERATIONS) {
      this.closeEditor(editor);
      throw new NotFoundException('Reopen configuration.');
    }
    editor.operations.add(request.operationId);
    const promise = this.config
      .save(editor.dialog, message)
      .then((saved) => {
        const reply = VoiceSettingsHostMessageSchema.parse(saved.reply);
        if (reply.dialogId !== editor.dialog.dialogId) throw new Error('Invalid configuration reply.');
        const parsed = VoiceConfigSavedSchema.parse({
          operationId: request.operationId,
          result: { type: reply.type, payload: reply.payload },
          ...(saved.voiceChatRef ? { voiceChatRef: saved.voiceChatRef } : {}),
        });
        if (
          parsed.result.type === 'saved' &&
          (parsed.result.payload.canonicalValues.profileId !== editor.binding.profileId ||
            Object.keys(parsed.result.payload.secretStatus).sort().join('\0') !==
              Object.keys(editor.dialog.init.payload.secretStatus).sort().join('\0') ||
            (editor.binding.scope === 'voiceChat' &&
              (!parsed.voiceChatRef || parsed.voiceChatRef.instanceId !== this.instance.instanceId)))
        )
          throw new Error('Invalid bound configuration reply.');
        if (parsed.result.type === 'saved') editor.completed = parsed;
        return parsed;
      })
      .finally(() => {
        editor.active = undefined;
        // Replacement values exist only in this active call; no result, log or retained editor owns them.
        for (const change of Object.values(request.candidate.secretChanges))
          if (change.action === 'replace') change.value = '';
        if (message.type === 'candidate')
          for (const change of Object.values(message.payload.secretChanges))
            if (change.action === 'replace') change.value = '';
      });
    editor.active = { id: request.operationId, fingerprint, promise };
    return promise;
  }

  close(input: VoiceConfigHandle): { closed: true } {
    const { handle } = VoiceConfigHandleSchema.parse(input);
    const editor = this.authorize(handle, true);
    this.closeEditor(editor);
    return VoiceConfigClosedSchema.parse({ closed: true });
  }

  private view(handle: string, editor: Editor): VoiceConfigOpened {
    return VoiceConfigOpenedSchema.parse({
      handle,
      resourceId: editor.dialog.settingsResourceId,
      expiresAt: editor.expiresAt,
      init: editor.dialog.init.payload,
      ...(editor.completed ? { completed: editor.completed } : {}),
    });
  }

  private requireReady(): void {
    if (!this.ready) throw new ServiceUnavailableException('Configuration is not ready.');
  }

  private authorize(handle: string, closing = false): Editor {
    this.requireReady();
    const editor = this.editors.get(handle);
    if (!editor) throw new NotFoundException();
    if (editor.expiresAt <= Date.now()) this.closeEditor(editor);
    if (editor.closed && !closing) throw new NotFoundException('The editor closed or expired.');
    const binding = editor.binding;
    try {
      if (binding.scope === 'voiceChat') {
        if (binding.mode === 'create') this.requireProject(binding.projectRef);
        else {
          const chat = this.chats.get(binding.voiceChatRef);
          if (!chat) throw new NotFoundException();
          this.requireProject(chat.projectRef);
        }
      }
      this.requirePlugin(binding);
    } catch (error) {
      this.closeEditor(editor);
      throw error;
    }
    return editor;
  }

  private requireProject(project: ProjectRef): void {
    if (project.instanceId !== this.instance.instanceId) throw new NotFoundException();
    this.meta.requireWorkspace(project.cwd);
  }

  private requirePlugin(binding: Binding): void {
    const installed = this.registry.get(binding.pluginId, binding.profileId, binding.configSchemaVersion);
    if (!installed || !this.assets.get(installed.manifest.settingsResourceId))
      throw new NotFoundException('The plugin editor is unavailable.');
  }

  private closeEditor(editor: Editor): void {
    if (editor.closed) return;
    this.config.close(editor.dialog);
    editor.closed = true;
  }

  private expire(): void {
    for (const [handle, editor] of this.editors) {
      if (editor.closed && !editor.active) {
        this.editors.delete(handle);
        continue;
      }
      if (editor.expiresAt > Date.now()) continue;
      this.closeEditor(editor);
      if (!editor.active) this.editors.delete(handle);
    }
    this.config.discardDialogsBefore(Math.max(0, Date.now() - HANDLE_LIFETIME_MS));
  }

  private maintain(): Promise<void> {
    if (this.maintenance) return this.maintenance;
    if (!this.ready) return Promise.resolve();
    this.maintenance = Promise.resolve()
      .then(() => {
        if (!this.ready) return;
        this.expire();
        return this.config.cleanupBatch();
      })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.maintenance = undefined;
      });
    return this.maintenance;
  }
}

async function boundedDrain(work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DRAIN_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
