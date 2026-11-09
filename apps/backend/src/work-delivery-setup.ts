import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { DB_KEY_ACCOUNT } from '@pi-kit/protocol';
import { inspectWorkDeliveryProfile } from './db/work-delivery-enrollment';
import { startupSecretStore } from './secrets/security-config';

/** Standalone offline command. Never imported by Nest, the normal backend entry, or a network route. */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--profile' || !isAbsolute(args[1]))
    throw new Error('Usage: pi-kit work-delivery-setup --profile <absolute existing profile path>');
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env['SSH_CONNECTION'] || process.env['SSH_TTY'])
    throw new Error('Setup requires a local interactive terminal. Piped, unattended and remote input is refused.');
  const profile = await inspectWorkDeliveryProfile(args[1], async () => {
    const recovery = process.env['PI_KIT_DB_KEY'];
    if (recovery !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(recovery)) throw new Error('The original database key is required.');
      return recovery;
    }
    const store = startupSecretStore(args[1]);
    if (!store.available() || !store.getExisting)
      throw new Error('An existing-only credential read is unavailable. Provide the original PI_KIT_DB_KEY locally.');
    const key = await store.getExisting(DB_KEY_ACCOUNT);
    if (!key)
      throw new Error('The selected existing credential is missing. Provide the original PI_KIT_DB_KEY locally.');
    return key;
  });
  process.stdout.write(
    `Profile: ${profile.scope}\nOwner: ${profile.ownerInstanceId}\n` +
      'Stop the app and background host before setup. Existing identity, chats and protection will be preserved.\n' +
      'Confirm only if this owner has NEVER used durable work delivery. This is your first-use attestation, not proof of historical absence.\n' +
      'Loss or rollback of all enrollment evidence cannot be detected. An interrupted setup can leave durable sending unavailable; legacy work remains usable. Setup cannot repair or resume it.\n' +
      `Type this exact line to begin:\n${profile.attestation}\n> `,
  );
  const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  reader.on('SIGINT', () => reader.close());
  let typed: string | undefined;
  try {
    for await (const line of reader) {
      typed = line;
      break;
    }
  } finally {
    reader.close();
  }
  if (typed === undefined) throw new Error('Setup cancelled. Nothing was enrolled.');
  profile.enroll(typed);
  process.stdout.write('Continuity setup completed. Restart the app or background host.\n');
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Setup failed. Existing evidence was retained.'}\n`);
  process.exitCode = 1;
});
