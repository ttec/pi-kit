import { lstatSync } from 'node:fs';

/** Captured path-stat identity, not a native SQLite handle identity or protection against arbitrary live replacement. */
export function databaseFileIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Expected a regular storage file.');
  return `${stat.dev}:${stat.ino}`;
}

/** Existing-store preservation and retained exclusive admission for offline setup; never a user/network flag. */
export interface ExistingDatabaseIdentity {
  fileIdentity: string;
  ownerInstanceId: string;
  protection: 'plain' | 'encrypted';
}
