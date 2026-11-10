export type ConfirmedVoiceIntent = { name: string; current: boolean } & (
  | { op: 'archive' | 'delete'; disposition: 'keep' | 'remove' }
  | { op: 'unarchive' | 'merge' | 'handoff' }
  | { op: 'sync'; strategy: 'merge' | 'rebase' }
  | { op: 'move' | 'branch'; branch: string }
);

const digitWords = new Map(
  [
    'zero null',
    'one eins',
    'two zwei',
    'three drei',
    'four vier',
    'five fünf',
    'six sechs',
    'seven sieben',
    'eight acht',
    'nine neun',
  ].flatMap((words, digit) => words.split(' ').map((word) => [word, String(digit)] as const)),
);

export function spokenConfirmation(text: string): string | undefined {
  const match = /^(?:confirm|bestätige)\s+(?:code\s+|den code\s+)?([\p{L}\d\s,-]{6,50})[.!]?$/iu.exec(text.trim());
  if (!match) return;
  const digits = match[1]
    .toLowerCase()
    .split(/[\s,-]+/u)
    .filter(Boolean)
    .map((part) => (/^\d+$/u.test(part) ? part : (digitWords.get(part) ?? '?')))
    .join('');
  return /^\d{6}$/u.test(digits) ? digits : undefined;
}

// Complete imperatives only. Quotes delimit titles that contain command keywords.
const target = '(?:"([^"\\r\\n]{1,200})"|([^"\\r\\n]{1,200}?))';
const branch = '([^"\\s]{1,200})';
const pattern = (source: string) => new RegExp('^' + source + '$', 'iu');
const destructive = pattern(
  '(archive|delete|archiviere|lösche) (?:the )?thread ' + target + '(?: and (keep|remove) the worktree)?',
);
const simple = pattern('(unarchive|dearchiviere|merge|handoff) (?:the )?thread ' + target);
const sync = pattern('sync (?:the )?worktree (?:of|for) thread ' + target + '(?: (?:by|with) (merge|rebase))?');
const move = pattern('move thread ' + target + ' into a worktree on branch ' + branch);
const create = pattern('create branch ' + branch + ' in the worktree of thread ' + target);
const local = pattern('(?:handoff|hand(?: off)?) thread ' + target + ' (?:off )?to local');
const mergeBack = pattern('merge (?:back )?(?:the )?worktree of thread ' + target + '(?: back)?');

function destination(match: RegExpExecArray, quotedIndex: number) {
  const name = (match[quotedIndex] ?? match[quotedIndex + 1]).trim();
  if (!name) return;
  return { name, current: !match[quotedIndex] && /^(?:current(?: thread)?|aktueller thread|aktuell)$/iu.test(name) };
}

export function parseConfirmedVoiceIntent(text: string): ConfirmedVoiceIntent | undefined {
  const command = text
    .trim()
    .replace(/^(?:please|bitte)\s+/iu, '')
    .replace(/^(archive|delete|unarchive|merge|handoff) (?:the )?current thread(?=\s|[.!]?$)/iu, '$1 thread current')
    .replace(/[.!]$/u, '');
  const remove = destructive.exec(command);
  if (remove) {
    const target = destination(remove, 2);
    const op = /^(?:archive|archiviere)$/iu.test(remove[1]) ? 'archive' : 'delete';
    if (target) return { op, ...target, disposition: remove[4]?.toLowerCase() === 'remove' ? 'remove' : 'keep' };
  }
  const handoff = local.exec(command);
  if (handoff) {
    const target = destination(handoff, 1);
    if (target) return { op: 'handoff', ...target };
  }
  const merge = mergeBack.exec(command);
  if (merge) {
    const target = destination(merge, 1);
    if (target) return { op: 'merge', ...target };
  }
  const change = simple.exec(command);
  if (change) {
    const target = destination(change, 2);
    const verb = change[1].toLowerCase();
    const op = verb === 'merge' ? 'merge' : verb === 'handoff' ? 'handoff' : 'unarchive';
    if (target) return { op, ...target };
  }
  const syncWorktree = sync.exec(command);
  if (syncWorktree) {
    const target = destination(syncWorktree, 1);
    if (target)
      return { op: 'sync', ...target, strategy: syncWorktree[3]?.toLowerCase() === 'rebase' ? 'rebase' : 'merge' };
  }
  const moved = move.exec(command);
  if (moved) {
    const target = destination(moved, 1);
    if (target) return { op: 'move', ...target, branch: moved[3] };
  }
  const newBranch = create.exec(command);
  if (newBranch) {
    const target = destination(newBranch, 2);
    if (target) return { op: 'branch', ...target, branch: newBranch[1] };
  }
  return undefined;
}
