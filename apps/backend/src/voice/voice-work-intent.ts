type Destination = { kind: 'current' } | { kind: 'named'; name: string };

export type VoiceWorkIntent =
  | { op: 'create'; title?: string; project?: string; worktree: boolean; text?: string }
  | { op: 'send'; target: Destination; text: string }
  | { op: 'rename'; target: Destination; title: string }
  | { op: 'focus'; target: Extract<Destination, { kind: 'named' }> }
  | { op: 'fork' | 'clone'; target: Destination };

export type VoiceRoutineOp = VoiceWorkIntent['op'];

// The backend runs on Node 24 while its TypeScript emit target is ES2021.
const indexed = (pattern: RegExp) => new RegExp(pattern.source, pattern.flags + 'd');
const sendCommand = indexed(
  /^(?:(?:can|could|would) you (?:please )?)?send(?:\s+(?:to|an)\s+([^:\r\n]{1,200}?))?(?:\s*:\s*|\s+(?:the task|the message|die aufgabe)(?:\s*:\s*|\s+))([\s\S]+)$/iu,
);
const germanSendCommand = indexed(
  /^(?:sende|schick(?:e)?)(?:\s+(?:mir|mal|bitte)){0,3}(?:\s+(?:an|in|to)\s+([^:\r\n]{1,200}?))?(?:\s*:\s*|\s+(?:die aufgabe|die nachricht|folgendes|the task)(?:\s*:\s*|\s+))([\s\S]+)$/iu,
);
const germanPoliteSendCommand = indexed(
  /^kannst du(?:\s+(?:mir|mal|bitte)){0,3}(?:\s+(?:an|in)\s+([^:\r\n]{1,200}?))?\s+(?:schicken|senden)(?:\s*:\s*|\s+(?:die aufgabe|die nachricht|folgendes)(?:\s*:\s*|\s+))([\s\S]+)$/iu,
);
const renameCommand = indexed(
  /^(?:rename thread\s+(.+?)\s+to\s+(.+)|benenne thread\s+(.+?)\s+in\s+(.+?)(?:\s+um)?)$/iu,
);
const copyCommand = indexed(/^(fork|clone|forke|klone)\s+thread\s+(.+)$/iu);
const namedStatus = indexed(
  /^(?:(?:what is the )?status of|(?:wie ist der )?status von)\s+thread\s+(.{1,200}?)\s*\??$/iu,
);
const createCommand = indexed(
  /^(?:(?:(?:can|could|would) you (?:please )?)?create (?:a )?(?:new )?(?:work[- ]?)?thread|(?:erstelle|leg(?:e)?) (?:bitte )?(?:einen )?(?:neuen )?(?:arbeits|work[- ]?)?thread(?: an)?|kannst du (?:bitte )?(?:einen )?(?:neuen )?(?:arbeits|work[- ]?)?thread (?:anlegen|erstellen))(?:\s+(?:named|namens)\s+(.{1,200}?))?(?:(?:,?\s+und zwar)?\s+(?:in (?:the )?project|in projekt|im projekt|unter dem projekt)\s+(.{1,200}?))?(?:\s+(in (?:a )?worktree|im worktree|in einem worktree))?$/iu,
);

/** Hide quoted spans from keyword matching while retaining offsets into the actual user turn. */
function maskQuoted(input: string): string {
  let closing: string | undefined;
  return input.replace(/[\s\S]/g, (character) => {
    if (closing) {
      if (character === closing) closing = undefined;
      return '\u0001';
    }
    closing = character === '"' ? '"' : character === '“' ? '”' : character === '„' ? '“' : undefined;
    return closing ? '\u0001' : character;
  });
}

function operand(input: string, match: RegExpExecArray, index: number): string | undefined {
  const range = match.indices?.[index];
  if (!range) return;
  const value = input.slice(...range).trim();
  const quoted = /^(?:"([^"“”„]+)"|“([^"“”„]+)”|„([^"“”„]+)“)$/u.exec(value);
  if (quoted) return (quoted[1] ?? quoted[2] ?? quoted[3]).trim() || undefined;
  return value && !/["“”„]/u.test(value) ? value : undefined;
}

function isQuoted(input: string, match: RegExpExecArray, index: number): boolean {
  const offset = match.indices?.[index]?.[0];
  return offset !== undefined && /["“„]/u.test(input[offset]);
}

function target(name: string, quoted: boolean): Destination {
  return !quoted &&
    /^(?:current|(?:this|the current) (?:work[- ]?)?thread|aktuell|(?:diesen|diesem|den aktuellen|dem aktuellen|aktueller) (?:arbeits|work[- ]?)?thread)$/iu.test(
      name,
    )
    ? { kind: 'current' }
    : { kind: 'named', name };
}

/** Parse explicit commands and named status questions from the actual user turn. */
export function parseVoiceWorkIntent(text: string): VoiceWorkIntent | undefined {
  const input = text
    .trim()
    .replace(/^(?:okay|ok)[, ]+\s*/iu, '')
    .replace(/^(?:please|bitte)\s+/iu, '');
  const masked = maskQuoted(input);
  const status = namedStatus.exec(masked);
  if (status) {
    const name = operand(input, status, 1);
    return name ? { op: 'focus', target: { kind: 'named', name } } : undefined;
  }
  const send = sendCommand.exec(masked) ?? germanSendCommand.exec(masked) ?? germanPoliteSendCommand.exec(masked);
  if (send) {
    const name = operand(input, send, 1);
    if (send[1] && !name) return;
    const assignmentStart = send.indices?.[2]?.[0];
    if (assignmentStart === undefined) return;
    const assignment = input.slice(assignmentStart).trimStart();
    if (assignment)
      return {
        op: 'send',
        target: name ? target(name, isQuoted(input, send, 1)) : { kind: 'current' },
        text: assignment,
      };
    return;
  }

  const rename = renameCommand.exec(masked);
  if (rename) {
    const titleIndex = rename[1] ? 2 : 4;
    const separator = rename[1] ? /\s+to(?=\s)/giu : /\s+in(?=\s)/giu;
    const start = rename.indices?.[titleIndex - 1]?.[0];
    if (start === undefined) return;
    const operands = masked.slice(start);
    if ([...operands.matchAll(separator)].length !== 1) return;
    const name = operand(input, rename, titleIndex - 1);
    const title = operand(input, rename, titleIndex);
    if (name && title) return { op: 'rename', target: target(name, isQuoted(input, rename, titleIndex - 1)), title };
    return;
  }

  const copy = copyCommand.exec(masked);
  if (copy) {
    const name = operand(input, copy, 2);
    if (name)
      return {
        op: /^(fork|forke)$/iu.test(copy[1]) ? 'fork' : 'clone',
        target: target(name, isQuoted(input, copy, 2)),
      };
    return;
  }

  const separator = /:|\s+(?:and (?:send|start)|with the task|und (?:sende|starte)|mit der aufgabe)\s+/iu.exec(masked);
  const rawHeader = separator ? masked.slice(0, separator.index).trimEnd() : masked;
  const polite = /^(?:(?:can|could|would) you|kannst du)\b/iu.test(rawHeader);
  const header = polite ? rawHeader.replace(/[.?]$/u, '') : rawHeader;
  const assignment = separator ? input.slice(separator.index + separator[0].length).trimStart() : undefined;
  if (header.length > 500 || assignment === '') return;
  const create = createCommand.exec(header);
  if (!create) return;
  const title = operand(input, create, 1);
  const project = operand(input, create, 2);
  if ((create[1] && !title) || (create[2] && !project)) return;
  if (polite && !/\b(?:please|bitte)\b/iu.test(header) && !title && !project && !assignment && !create[3]) return;
  const reserved = header.match(
    /\s+(?:in (?:the )?project|in projekt|im projekt|unter dem projekt|in (?:a )?worktree|im worktree|in einem worktree)(?=\s|$)/giu,
  );
  if ((reserved?.length ?? 0) !== Number(!!project) + Number(!!create[3])) return;
  return {
    op: 'create',
    title:
      title && (isQuoted(input, create, 1) || !/^(?:choose a title|wähle einen titel)$/iu.test(title))
        ? title
        : undefined,
    project,
    worktree: !!create[3],
    text: assignment,
  };
}
