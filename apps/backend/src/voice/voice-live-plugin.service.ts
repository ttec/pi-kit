import { Injectable } from '@nestjs/common';
import type {
  GetChatHistoryCall,
  GetChatHistoryReply,
  HistorySelection,
  VoiceSessionBootstrap,
  VoiceSubmitTextResult,
  VoiceSavePluginStateResult,
  VoiceHostSessionEvent,
  VoiceProfileWorkReadCall,
  VoiceProfileWorkReadReply,
  VoiceProfileWorkFeedback,
  VoiceProfileWorkContext,
} from '@pi-kit/protocol';
import { z } from 'zod';
import { VoicePluginRegistry } from './plugin-registry';

export interface VoiceLiveHost {
  assertCurrent(ending?: boolean): void;
  failed(): void;
  event(value: unknown): unknown;
  microphoneFinal?(value: unknown): unknown;
  workReadbackSent?(readbackId: string): void;
  beginCheckpoint(writeId: string): (value: unknown) => VoiceSavePluginStateResult;
  history(call: GetChatHistoryCall): Promise<GetChatHistoryReply>;
  currentWorkHistory(request: { callId: string; count: number }): Promise<() => GetChatHistoryReply>;
  readWork(call: VoiceProfileWorkReadCall): Promise<() => VoiceProfileWorkReadReply>;
  proposeCurrentWork(text: string): boolean;
  inputs(afterHistorySeq?: number): readonly (VoiceSubmitTextResult & { text: string })[];
  credential(slot: string): Promise<string>;
  onRevoke(callback: () => void): () => void;
}
export interface VoiceLiveAdapter {
  onHostEvent?(event: VoiceHostSessionEvent): void;
  workFeedback?(feedback: VoiceProfileWorkFeedback, context?: VoiceProfileWorkContext): Promise<void>;
  start(bootstrap: VoiceSessionBootstrap): Promise<void>;
  input(input: VoiceSubmitTextResult & { text: string; contextOnly?: true }): Promise<unknown>;
  flush(input: {
    endId: string;
    writeId: string;
    expectedRevision: number;
    throughHistorySeq: number;
  }): Promise<unknown>;
  close(): void | Promise<void>;
}
export interface VoiceLivePlugin {
  readonly pluginId: string;
  readonly profileId: string;
  readonly configSchemaVersion: number;
  readonly stateFormats: readonly number[];
  readonly resumeHistory?: HistorySelection;
  create(host: VoiceLiveHost): VoiceLiveAdapter;
}

/** Installed adapters register explicitly; no provider-specific implementation or default is selected. */
@Injectable()
export class VoiceLivePluginRegistry {
  private readonly plugins = new Map<string, VoiceLivePlugin>();
  constructor(private readonly configuration: VoicePluginRegistry) {}
  register(plugin: VoiceLivePlugin): void {
    const configured = this.configuration.get(plugin.pluginId, plugin.profileId, plugin.configSchemaVersion);
    const formats = z.array(z.number().int().positive()).min(1).max(32).parse(plugin.stateFormats);
    const key = this.key(plugin);
    if (!configured || this.plugins.has(key) || new Set(formats).size !== formats.length)
      throw new Error('Invalid live plugin registration.');
    this.plugins.set(key, Object.freeze({ ...plugin, stateFormats: Object.freeze(formats) }));
  }
  get(binding: Pick<VoiceLivePlugin, 'pluginId' | 'profileId' | 'configSchemaVersion'>) {
    return this.plugins.get(this.key(binding));
  }
  private key(binding: Pick<VoiceLivePlugin, 'pluginId' | 'profileId' | 'configSchemaVersion'>) {
    return JSON.stringify([binding.pluginId, binding.profileId, binding.configSchemaVersion]);
  }
}
