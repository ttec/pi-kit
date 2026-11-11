import { Injectable } from '@nestjs/common';
import {
  VoicePluginManifestSchema,
  VoicePluginSecretStatusSchema,
  type VoicePluginConfigCandidate,
  type VoicePluginConfigValues,
  type VoicePluginManifest,
  type VoiceModelMetadata,
  type VoicePluginSecretStatus,
} from '@pi-kit/protocol';
import type { z } from 'zod';

export interface VoiceProfileContext {
  readonly uiLanguage: string;
}

export interface VoiceProfileValidator {
  readonly profileId: string;
  readonly configSchemaVersion: number;
  readonly secretSlots: readonly string[];
  readonly requiredSecretSlots?: readonly string[];
  readonly builtInDefaults?: () => VoicePluginConfigCandidate;
  /** Preserve unresolved choices in profile defaults while keeping saved thread values canonical. */
  readonly projectDefaults?: (
    candidate: VoicePluginConfigCandidate,
    canonical: VoicePluginConfigValues,
  ) => VoicePluginConfigCandidate;
  readonly normalize: (
    candidate: VoicePluginConfigCandidate,
    status: VoicePluginSecretStatus,
    context: VoiceProfileContext,
  ) => unknown;
  /** Canonical validation must not supply defaults or transform the normalized result. */
  readonly canonicalSchema: z.ZodType;
  /** Allowlisted display metadata only. Saved configuration never leaves through this projection. */
  readonly modelMetadata?: (fixedConfig: unknown) => VoiceModelMetadata | undefined;
}

@Injectable()
export class VoicePluginRegistry {
  private readonly installed = new Map<
    string,
    { manifest: VoicePluginManifest; profiles: readonly VoiceProfileValidator[] }
  >();

  register(input: unknown, profiles: readonly VoiceProfileValidator[]): void {
    const manifest = VoicePluginManifestSchema.parse(input);
    if (this.installed.has(manifest.pluginId) || manifest.profiles.length !== profiles.length)
      throw new Error('Invalid plugin registration.');
    const registered = manifest.profiles.map((identity) => {
      const matches = profiles.filter(
        (profile) =>
          profile.profileId === identity.profileId && profile.configSchemaVersion === identity.configSchemaVersion,
      );
      if (matches.length !== 1) throw new Error('Invalid profile registration.');
      const profile = matches[0];
      const status = Object.fromEntries(profile.secretSlots.map((slot) => [slot, 'missing']));
      if (
        !VoicePluginSecretStatusSchema.safeParse(status).success ||
        new Set(profile.secretSlots).size !== profile.secretSlots.length ||
        new Set(profile.requiredSecretSlots).size !== (profile.requiredSecretSlots?.length ?? 0) ||
        profile.requiredSecretSlots?.some((slot) => !profile.secretSlots.includes(slot))
      )
        throw new Error('Invalid credential slot registration.');
      return Object.freeze({
        ...profile,
        secretSlots: Object.freeze([...profile.secretSlots]),
        requiredSecretSlots: Object.freeze([...(profile.requiredSecretSlots ?? [])]),
      });
    });
    this.installed.set(manifest.pluginId, { manifest, profiles: Object.freeze(registered) });
  }

  get(pluginId: string, profileId: string, version: number) {
    const plugin = this.installed.get(pluginId);
    const profile = plugin?.profiles.find(
      (entry) => entry.profileId === profileId && entry.configSchemaVersion === version,
    );
    return plugin && profile ? { manifest: structuredClone(plugin.manifest), profile } : undefined;
  }

  listProfiles() {
    return [...this.installed.values()].flatMap(({ manifest }) =>
      manifest.profiles.map(({ profileId, configSchemaVersion }) => ({
        pluginId: manifest.pluginId,
        profileId,
        configSchemaVersion,
      })),
    );
  }

  getManifest(pluginId: string): VoicePluginManifest | undefined {
    const manifest = this.installed.get(pluginId)?.manifest;
    return manifest && structuredClone(manifest);
  }
}
