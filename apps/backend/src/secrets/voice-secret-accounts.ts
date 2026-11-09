/** Native accounts are host-created versions, never plugin slot names or caller-selected provider accounts. */
export function isVoiceVersionAccount(account: string): boolean {
  return /^voice-(?:identity|credential)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    account,
  );
}

export function isVoiceIdentityAccount(account: string): boolean {
  return account.startsWith('voice-identity-') && isVoiceVersionAccount(account);
}
