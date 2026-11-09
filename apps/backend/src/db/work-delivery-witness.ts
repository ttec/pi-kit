import Database from 'better-sqlite3-multiple-ciphers';
import { z } from 'zod';
export { databaseFileIdentity as fileIdentity } from './database-file-identity';

export const workWitnessSchema = z.strictObject({
  version: z.literal(1),
  scope: z.string().min(1),
  ownerInstanceId: z.uuid(),
  registerId: z.uuid(),
  witnessId: z.uuid(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  token: z.uuid(),
});
export type WorkWitness = z.infer<typeof workWitnessSchema>;

export const workEnrollmentSchema = z.strictObject({
  state: z.enum(['pending', 'ready']),
  attestationVersion: z.literal(1),
  attestedAt: z.iso.datetime(),
  witness: workWitnessSchema.extend({ revision: z.literal(0) }),
});

/** Existing-only connection; its caller owns closing. Creation belongs solely to deliberate offline enrollment. */
export function openWorkWitness(path: string): Database.Database {
  const witness = new Database(path, { fileMustExist: true });
  try {
    // PERSIST is connection-local: a reopen reports DELETE until explicitly selected again.
    if (witness.pragma('journal_mode = PERSIST', { simple: true }) !== 'persist')
      throw new Error('Witness journal policy mismatch.');
    witness.pragma('synchronous = EXTRA');
    witness.pragma('busy_timeout = 5000');
    witness.pragma('fullfsync = ON');
    if (
      witness.pragma('synchronous', { simple: true }) !== 3 ||
      witness.pragma('fullfsync', { simple: true }) !== 1 ||
      witness.pragma('quick_check', { simple: true }) !== 'ok'
    )
      throw new Error('Witness durability unavailable.');
    return witness;
  } catch (error) {
    witness.close();
    throw error;
  }
}
