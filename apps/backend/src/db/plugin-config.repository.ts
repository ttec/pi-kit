import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  VoiceChatRef,
  VoicePluginConfigCandidate,
  VoicePluginConfigSnapshot,
  VoiceSettingsHostMessage,
} from '@pi-kit/protocol';
import type Database from 'better-sqlite3-multiple-ciphers';
import { DatabaseService } from './database.service';

export type CredentialReferences = Record<string, string>;
export interface VoiceConfigPlan {
  dialog: { id: string; token: string };
  ownerKey: string;
  config: VoicePluginConfigSnapshot;
  actions: Record<string, 'keep' | 'replace' | 'clear'>;
  baseReferences: CredentialReferences;
  seed?: { key: string; revision: number; ownerKey: string };
  reply: VoiceSettingsHostMessage;
  defaultsValues?: VoicePluginConfigCandidate;
  instanceId?: string;
}
export interface VoiceConfigSaveResult {
  reply: VoiceSettingsHostMessage;
  voiceChatRef?: VoiceChatRef;
}
/** Only the database layer interprets this immutable, synchronous commit participant. */
export interface VoiceConfigCommit {
  readonly operationId: string;
  readonly attemptId: string;
}

export interface VoiceCleanupCursor {
  accountAfter?: string;
  operationAfter?: string;
}

export interface VoiceCleanupPage {
  accounts: string[];
  hasMoreAccounts: boolean;
  operationAfter?: string;
  hasMoreOperations: boolean;
}
interface OperationRow {
  id: string;
  fingerprint: string;
  identity_account: string | null;
  plan_json: string | null;
  attempt_id: string | null;
  result_json: string | null;
}
export interface ConfigOperation {
  id: string;
  fingerprint: string;
  identityAccount?: string;
  plan?: VoiceConfigPlan;
  result?: VoiceConfigSaveResult;
}
export class VoiceConfigConflict extends Error {
  constructor() {
    super('The configuration changed. Reopen settings and retry.');
  }
}

export function stableConfigJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

function references(db: Database.Database, ownerKey: string): CredentialReferences {
  const rows = db
    .prepare('SELECT slot, account FROM voice_credential_references WHERE owner_key = ?')
    .all(ownerKey) as { slot: string; account: string }[];
  return Object.fromEntries(rows.map(({ slot, account }) => [slot, account]));
}

interface ProfileDefaults {
  snapshot: VoicePluginConfigSnapshot;
  values?: VoicePluginConfigCandidate;
}

function defaults(db: Database.Database, key: string): ProfileDefaults | undefined {
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as
    { value_json: string } | undefined;
  if (!row) return undefined;
  const stored = JSON.parse(row.value_json) as ProfileDefaults | VoicePluginConfigSnapshot;
  return 'snapshot' in stored ? stored : { snapshot: stored };
}

/** Runs on the same connection and inside the config mutation's already-durable transaction. */
export function completeVoiceConfigCommit(
  db: Database.Database,
  commit: VoiceConfigCommit,
  voiceChatId?: string,
): void {
  if (!db.inTransaction) throw new Error('Configuration references require a transaction.');
  const row = db.prepare('SELECT * FROM voice_config_operations WHERE id = ?').get(commit.operationId) as
    OperationRow | undefined;
  if (!row || !row.plan_json || row.result_json || row.attempt_id !== commit.attemptId) throw new VoiceConfigConflict();
  const plan = JSON.parse(row.plan_json) as VoiceConfigPlan;
  if (
    !db
      .prepare('SELECT 1 FROM voice_config_dialogs WHERE id = ? AND token = ? AND context_json IS NOT NULL')
      .get(plan.dialog.id, plan.dialog.token)
  )
    throw new VoiceConfigConflict();
  if (plan.seed && defaults(db, plan.seed.key)?.snapshot.configRevision !== plan.seed.revision)
    throw new VoiceConfigConflict();
  if (stableConfigJson(references(db, plan.seed?.ownerKey ?? plan.ownerKey)) !== stableConfigJson(plan.baseReferences))
    throw new VoiceConfigConflict();
  const staged = db
    .prepare(
      "SELECT slot, account FROM voice_credential_versions WHERE operation_id = ? AND attempt_id = ? AND purpose = 'credential' AND state = 'ready'",
    )
    .all(commit.operationId, commit.attemptId) as { slot: string; account: string }[];
  const replacements = Object.fromEntries(staged.map(({ slot, account }) => [slot, account]));
  const next: CredentialReferences = {};
  for (const [slot, action] of Object.entries(plan.actions)) {
    const account =
      action === 'replace' ? replacements[slot] : action === 'keep' ? plan.baseReferences[slot] : undefined;
    if (action === 'replace' && !account) throw new VoiceConfigConflict();
    if (!account) continue;
    const version = db.prepare('SELECT state FROM voice_credential_versions WHERE account = ?').get(account) as
      { state: string } | undefined;
    if (!version || (action === 'replace' ? version.state !== 'ready' : version.state !== 'live'))
      throw new VoiceConfigConflict();
    next[slot] = account;
  }
  db.prepare('DELETE FROM voice_credential_references WHERE owner_key = ?').run(plan.ownerKey);
  for (const [slot, account] of Object.entries(next)) {
    db.prepare('INSERT INTO voice_credential_references(owner_key, slot, account) VALUES (?, ?, ?)').run(
      plan.ownerKey,
      slot,
      account,
    );
    db.prepare("UPDATE voice_credential_versions SET state = 'live' WHERE account = ?").run(account);
  }
  const result: VoiceConfigSaveResult = {
    reply: plan.reply,
    ...(voiceChatId && plan.instanceId ? { voiceChatRef: { instanceId: plan.instanceId, voiceChatId } } : {}),
  };
  db.prepare(
    'UPDATE voice_config_operations SET result_json = ?, plan_json = NULL, attempt_id = NULL WHERE id = ?',
  ).run(JSON.stringify(result), commit.operationId);
}

@Injectable()
export class PluginConfigRepository {
  constructor(private readonly database: DatabaseService) {}
  private get db() {
    return this.database.db;
  }
  private transaction<T>(write: () => T): T {
    return this.database.durable(() => this.db.transaction(write).immediate());
  }

  getOperation(id: string): ConfigOperation | undefined {
    const row = this.db.prepare('SELECT * FROM voice_config_operations WHERE id = ?').get(id) as
      OperationRow | undefined;
    return (
      row && {
        id: row.id,
        fingerprint: row.fingerprint,
        ...(row.identity_account ? { identityAccount: row.identity_account } : {}),
        ...(row.plan_json ? { plan: JSON.parse(row.plan_json) as VoiceConfigPlan } : {}),
        ...(row.result_json ? { result: JSON.parse(row.result_json) as VoiceConfigSaveResult } : {}),
      }
    );
  }

  getReferences(ownerKey: string): CredentialReferences {
    return references(this.db, ownerKey);
  }
  getDialog(id: string, binding: unknown): unknown {
    const row = this.db.prepare('SELECT binding_json, context_json FROM voice_config_dialogs WHERE id = ?').get(id) as
      { binding_json: string; context_json: string | null } | undefined;
    if (!row) return undefined;
    if (row.binding_json !== stableConfigJson(binding) || row.context_json === null) throw new VoiceConfigConflict();
    return JSON.parse(row.context_json) as unknown;
  }
  putDialog(id: string, binding: unknown, context: { token: string }): unknown {
    return this.transaction(() => {
      this.db
        .prepare('INSERT INTO voice_config_dialogs VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
        .run(id, stableConfigJson(binding), JSON.stringify(context), context.token, Date.now());
      return this.getDialog(id, binding);
    });
  }
  dialogActive(id: string, token: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM voice_config_dialogs WHERE id = ? AND token = ? AND context_json IS NOT NULL')
      .get(id, token);
  }
  closeDialog(id: string, token: string): void {
    this.transaction(() =>
      this.db.prepare('UPDATE voice_config_dialogs SET context_json = NULL WHERE id = ? AND token = ?').run(id, token),
    );
  }
  discardDialogsBefore(timestamp: number): void {
    this.transaction(() => this.db.prepare('DELETE FROM voice_config_dialogs WHERE created_at < ?').run(timestamp));
  }
  hasDefaults(key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(key);
  }
  getDefaults(key: string): VoicePluginConfigSnapshot | undefined {
    return defaults(this.db, key)?.snapshot;
  }
  getProfileDefaults(key: string): ProfileDefaults | undefined {
    return defaults(this.db, key);
  }
  initializeDefaults(key: string, config: VoicePluginConfigSnapshot, values?: VoicePluginConfigCandidate): void {
    this.transaction(() =>
      this.db
        .prepare('INSERT INTO settings(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
        .run(key, JSON.stringify(values ? { snapshot: config, values } : config)),
    );
  }
  getChatOwner(id: string): string | undefined {
    const row = this.db.prepare('SELECT create_id FROM voice_chats WHERE id = ?').get(id) as
      { create_id: string } | undefined;
    return row && 'voice-chat:' + row.create_id;
  }

  reserveIdentity(operationId: string): string {
    const account = 'voice-identity-' + randomUUID();
    this.transaction(() =>
      this.db
        .prepare("INSERT INTO voice_credential_versions VALUES (?, ?, ?, NULL, 'identity', 'staging')")
        .run(account, operationId, randomUUID()),
    );
    return account;
  }

  readyIdentity(account: string): void {
    const changed = this.transaction(
      () =>
        this.db
          .prepare(
            "UPDATE voice_credential_versions SET state = 'ready' WHERE account = ? AND purpose = 'identity' AND state = 'staging'",
          )
          .run(account).changes,
    );
    if (changed !== 1) throw new VoiceConfigConflict();
  }

  retireIdentity(account: string): void {
    this.transaction(() =>
      this.db
        .prepare(
          "UPDATE voice_credential_versions SET state = 'retired' WHERE account = ? AND NOT EXISTS (SELECT 1 FROM voice_config_operations WHERE identity_account = ?)",
        )
        .run(account, account),
    );
  }

  claim(id: string, fingerprint: string, identityAccount: string | undefined, plan: VoiceConfigPlan): ConfigOperation {
    return this.transaction(() => {
      if (!this.dialogActive(plan.dialog.id, plan.dialog.token)) throw new VoiceConfigConflict();
      const existing = this.getOperation(id);
      if (existing) {
        if (identityAccount)
          this.db
            .prepare("UPDATE voice_credential_versions SET state = 'retired' WHERE account = ?")
            .run(identityAccount);
        return existing;
      }
      if (identityAccount) {
        const changed = this.db
          .prepare(
            "UPDATE voice_credential_versions SET state = 'live' WHERE account = ? AND purpose = 'identity' AND state = 'ready'",
          )
          .run(identityAccount).changes;
        if (changed !== 1) throw new VoiceConfigConflict();
      }
      this.db
        .prepare(
          'INSERT INTO voice_config_operations(id, fingerprint, identity_account, plan_json) VALUES (?, ?, ?, ?)',
        )
        .run(id, fingerprint, identityAccount ?? null, JSON.stringify(plan));
      const operation = this.getOperation(id);
      if (!operation) throw new VoiceConfigConflict();
      return operation;
    });
  }

  beginAttempt(id: string): { commit: VoiceConfigCommit; accounts: CredentialReferences } {
    return this.transaction(() => {
      const operation = this.getOperation(id);
      if (!operation?.plan || operation.result) throw new VoiceConfigConflict();
      if (!this.dialogActive(operation.plan.dialog.id, operation.plan.dialog.token)) throw new VoiceConfigConflict();
      this.db
        .prepare(
          "UPDATE voice_credential_versions SET state = 'retired' WHERE operation_id = ? AND purpose = 'credential' AND state IN ('staging', 'ready')",
        )
        .run(id);
      const attemptId = randomUUID();
      this.db.prepare('UPDATE voice_config_operations SET attempt_id = ? WHERE id = ?').run(attemptId, id);
      const accounts: CredentialReferences = {};
      for (const [slot, action] of Object.entries(operation.plan.actions)) {
        if (action !== 'replace') continue;
        const account = 'voice-credential-' + randomUUID();
        this.db
          .prepare("INSERT INTO voice_credential_versions VALUES (?, ?, ?, ?, 'credential', 'staging')")
          .run(account, id, attemptId, slot);
        accounts[slot] = account;
      }
      return { commit: Object.freeze({ operationId: id, attemptId }), accounts };
    });
  }

  readyCredential(commit: VoiceConfigCommit, account: string): void {
    const changed = this.transaction(
      () =>
        this.db
          .prepare(
            "UPDATE voice_credential_versions SET state = 'ready' WHERE account = ? AND operation_id = ? AND attempt_id = ? AND state = 'staging' AND EXISTS (SELECT 1 FROM voice_config_operations WHERE id = ? AND attempt_id = ? AND result_json IS NULL)",
          )
          .run(account, commit.operationId, commit.attemptId, commit.operationId, commit.attemptId).changes,
    );
    if (changed !== 1) throw new VoiceConfigConflict();
  }

  abandon(commit: VoiceConfigCommit): void {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE voice_credential_versions SET state = 'retired' WHERE operation_id = ? AND attempt_id = ? AND purpose = 'credential' AND state IN ('staging', 'ready')",
        )
        .run(commit.operationId, commit.attemptId);
      this.db
        .prepare(
          'UPDATE voice_config_operations SET attempt_id = NULL WHERE id = ? AND attempt_id = ? AND result_json IS NULL',
        )
        .run(commit.operationId, commit.attemptId);
    });
  }

  saveDefaults(
    key: string,
    expectedRevision: number,
    config: VoicePluginConfigSnapshot,
    commit: VoiceConfigCommit,
    values?: VoicePluginConfigCandidate,
  ): void {
    this.transaction(() => {
      if ((defaults(this.db, key)?.snapshot.configRevision ?? 0) !== expectedRevision) throw new VoiceConfigConflict();
      this.db
        .prepare(
          'INSERT INTO settings(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
        )
        .run(key, JSON.stringify(values ? { snapshot: config, values } : config));
      completeVoiceConfigCommit(this.db, commit);
    });
  }

  /** Explicit restart recovery fences pending writers; it never reads credentials or changes committed refs. */
  recover(): void {
    this.transaction(() => {
      this.retireAbandoned();
      this.db.prepare('UPDATE voice_config_operations SET attempt_id = NULL WHERE result_json IS NULL').run();
      this.db
        .prepare(
          "UPDATE voice_credential_versions SET state = 'retired' WHERE state IN ('staging', 'ready') AND NOT EXISTS (SELECT 1 FROM voice_config_operations WHERE identity_account = account)",
        )
        .run();
    });
  }

  claimCleanupBatch(cursor: VoiceCleanupCursor, limit: number): VoiceCleanupPage {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) throw new Error('Invalid cleanup batch size.');
    return this.transaction(() => {
      const operations = this.db
        .prepare('SELECT * FROM voice_config_operations WHERE result_json IS NULL AND id > ? ORDER BY id LIMIT ?')
        .all(cursor.operationAfter ?? '', limit + 1) as OperationRow[];
      const selectedOperations = operations.slice(0, limit);
      this.retireOperations(selectedOperations);
      const versions = this.db
        .prepare(
          "SELECT account FROM voice_credential_versions WHERE account > ? AND state IN ('retired', 'live', 'tombstone') AND NOT EXISTS (SELECT 1 FROM voice_credential_references r WHERE r.account = voice_credential_versions.account) AND NOT EXISTS (SELECT 1 FROM voice_config_operations o WHERE o.identity_account = voice_credential_versions.account) ORDER BY account LIMIT ?",
        )
        .all(cursor.accountAfter ?? '', limit + 1) as { account: string }[];
      const accounts = versions.slice(0, limit).map(({ account }) => account);
      // Permanent tombstones fence activation even while an asynchronous native delete is in progress.
      for (const account of accounts)
        this.db.prepare("UPDATE voice_credential_versions SET state = 'tombstone' WHERE account = ?").run(account);
      return {
        accounts,
        hasMoreAccounts: versions.length > limit,
        hasMoreOperations: operations.length > limit,
        ...(operations.length > limit ? { operationAfter: selectedOperations.at(-1)?.id } : {}),
      };
    });
  }

  /** Called only inside a durable transaction; cancelled requests no longer need retry signing keys. */
  private retireAbandoned(): void {
    const rows = this.db
      .prepare('SELECT * FROM voice_config_operations WHERE result_json IS NULL')
      .all() as OperationRow[];
    this.retireOperations(rows);
  }

  private retireOperations(rows: readonly OperationRow[]): void {
    for (const row of rows) {
      const plan = row.plan_json && (JSON.parse(row.plan_json) as VoiceConfigPlan);
      if (plan && this.dialogActive(plan.dialog.id, plan.dialog.token)) continue;
      this.db.prepare('DELETE FROM voice_config_operations WHERE id = ? AND result_json IS NULL').run(row.id);
      this.db
        .prepare(
          "UPDATE voice_credential_versions SET state = 'retired' WHERE operation_id = ? AND state IN ('staging', 'ready', 'live') AND NOT EXISTS (SELECT 1 FROM voice_credential_references r WHERE r.account = voice_credential_versions.account) AND NOT EXISTS (SELECT 1 FROM voice_config_operations o WHERE o.identity_account = voice_credential_versions.account)",
        )
        .run(row.id);
    }
  }
}
