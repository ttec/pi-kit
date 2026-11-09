import { voiceConfigClose, voiceConfigRestore, voiceConfigSave, unwrap, type TypedClient } from '@pi-kit/api';
import {
  VoiceConfigCandidateSchema,
  VoiceConfigClosedSchema,
  VoiceConfigOpenedSchema,
  VoiceConfigSavedSchema,
  type VoiceConfigOpened,
  type VoiceConfigSaved,
} from '@pi-kit/protocol';
import type { VoiceSettingsSource } from './voice-settings-dialog.store';

export interface BoundVoiceSettingsSource extends VoiceSettingsSource {
  /** Read-only recovery of an uncertain response; never reopens or creates a replacement operation. */
  recover(): Promise<VoiceConfigSaved | undefined>;
  close(): Promise<void>;
}

/** The opaque handle stays in the host closure. The isolated frame receives only C-P payloads. */
export function bindVoiceSettingsSource(
  client: TypedClient,
  input: VoiceConfigOpened,
  saved: (result: VoiceConfigSaved) => void = () => undefined,
): BoundVoiceSettingsSource {
  const opened = VoiceConfigOpenedSchema.parse(input);
  if (opened.init.capabilities.some((capability) => capability !== 'secretChanges'))
    throw new Error('Unsupported editor capability.');
  let closed = false;
  let closing: Promise<void> | undefined;
  let busy = false;
  let uncertain = false;
  let pendingOperationId: string | undefined;
  let completed = opened.completed;
  const validateResult = (result: VoiceConfigSaved): VoiceConfigSaved => {
    if (
      result.result.type === 'saved' &&
      (result.result.payload.canonicalValues.profileId !== opened.init.values.profileId ||
        Object.keys(result.result.payload.secretStatus).sort().join('\0') !==
          Object.keys(opened.init.secretStatus).sort().join('\0'))
    )
      throw new Error('Invalid bound configuration reply.');
    return result;
  };
  if (completed) validateResult(completed);
  const close = (): Promise<void> => {
    closed = true;
    closing ??= (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await voiceConfigClose({
          client,
          body: { handle: opened.handle },
          signal: AbortSignal.timeout(5000),
        });
        if (response.response) {
          VoiceConfigClosedSchema.parse(await unwrap(Promise.resolve(response)));
          return;
        }
      }
      throw new Error('The configuration editor could not be closed.');
    })();
    return closing;
  };
  const recover = async (): Promise<VoiceConfigSaved | undefined> => {
    if (closed) throw new Error('The configuration editor is closed.');
    const expectedOperationId = pendingOperationId ?? completed?.operationId;
    const restored = VoiceConfigOpenedSchema.parse(
      await unwrap(voiceConfigRestore({ client, body: { handle: opened.handle } })),
    );
    if (closed) throw new Error('The configuration editor is closed.');
    if (restored.handle !== opened.handle || restored.resourceId !== opened.resourceId)
      throw new Error('Invalid editor restoration.');
    const receipt = restored.completed;
    if (receipt) {
      // Other saves/restores can settle while awaiting this response; neither identity may be replaced.
      if (
        [expectedOperationId, pendingOperationId, completed?.operationId].some(
          (operationId) => operationId !== undefined && receipt.operationId !== operationId,
        )
      )
        throw new Error('Invalid recovered save operation reply.');
      completed = validateResult(receipt);
      uncertain = false;
      pendingOperationId = undefined;
      saved(completed);
    }
    return completed;
  };
  return {
    resourceId: opened.resourceId,
    init: opened.init,
    close,
    recover,
    options: async () => {
      throw new Error('This editor has no dynamic options capability.');
    },
    async save(input, signal) {
      if (closed || signal.aborted || busy || uncertain || completed)
        throw new Error('Reopen or recover this configuration editor.');
      const candidate = VoiceConfigCandidateSchema.parse(input);
      const operationId = crypto.randomUUID();
      pendingOperationId = operationId;
      const body = { handle: opened.handle, operationId, candidate };
      const abort = () => {
        void close().catch(() => undefined);
      };
      signal.addEventListener('abort', abort, { once: true });
      busy = true;
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (closed || signal.aborted) throw new Error('The configuration editor is closed.');
          uncertain = true;
          const response = await voiceConfigSave({ client, body, signal });
          // Retry only an absent response. A malformed/HTTP failure keeps the uncertainty latch until recovery.
          if (!response.response) {
            uncertain = true;
            continue;
          }
          const result = VoiceConfigSavedSchema.parse(await unwrap(Promise.resolve(response)));
          if (result.operationId !== operationId) throw new Error('Invalid save operation reply.');
          validateResult(result);
          uncertain = false;
          pendingOperationId = undefined;
          if (closed || signal.aborted) throw new Error('The configuration editor is closed.');
          if (result.result.type === 'saved') {
            completed = result;
            saved(result);
          }
          return result.result;
        }
        const result = await recover();
        if (result?.operationId === operationId) return result.result;
        throw new Error('The save outcome is unknown. Recover this editor before retrying.');
      } finally {
        signal.removeEventListener('abort', abort);
        busy = false;
        for (const change of Object.values(candidate.secretChanges)) if (change.action === 'replace') change.value = '';
      }
    },
  };
}
