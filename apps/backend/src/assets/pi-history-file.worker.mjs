import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { serialize } from 'node:v8';
import { parentPort, workerData } from 'node:worker_threads';

const input = workerData;

class ReadFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** Read only the original descriptor length. Input chunks are fixed-size; retained records are JS strings. */
async function scan(file, length, wants, visit) {
  if (length === 0) return;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  let lineOffset = 0;
  let decoder = wants(lineOffset) ? new StringDecoder('utf8') : undefined;
  let parts = [];
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, length - offset), offset);
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (decoder) parts.push(decoder.write(chunk.subarray(start, end)));
      if (newline === -1) break;
      if (decoder) {
        parts.push(decoder.end());
        visit(lineOffset, parts.join(''));
      }
      lineOffset = offset + newline + 1;
      parts = [];
      decoder = wants(lineOffset) ? new StringDecoder('utf8') : undefined;
      start = newline + 1;
    }
    offset += bytesRead;
  }
  if (decoder && lineOffset < offset) {
    parts.push(decoder.end());
    visit(lineOffset, parts.join(''));
  }
}

function parseLine(line) {
  try {
    return JSON.parse(line.trim());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Pi skips malformed lines. Missing ancestors are checked when selecting the branch.
    return undefined;
  }
}

function sameVersion(before, after) {
  return before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function selectedEntries(file, stats) {
  const length = Number(stats.size);
  if (!Number.isSafeInteger(length)) throw new ReadFailure('limit');
  if (length === 0) return { entries: [], leafId: null };
  let header;
  let leafId = null;
  const index = new Map();
  const legacyOffsets = [];
  await scan(
    file,
    length,
    () => true,
    (offset, line) => {
      const entry = parseLine(line);
      if (!entry) return;
      if (!header) {
        if (entry.type !== 'session' || typeof entry.id !== 'string') throw new ReadFailure('corrupt');
        header = entry;
      } else if ((header.version ?? 1) < 2) {
        legacyOffsets.push(offset);
        if (legacyOffsets.length > input.maxEntries) throw new ReadFailure('limit');
      } else if (entry.type !== 'session') {
        if (typeof entry.id !== 'string' || !entry.id || index.has(entry.id)) throw new ReadFailure('corrupt');
        index.set(entry.id, { offset, parentId: entry.parentId });
        leafId = entry.id;
      }
    },
  );
  if (!header) throw new ReadFailure('corrupt');
  const version = header.version ?? 1;
  const offsets = legacyOffsets;
  if (version >= 2) {
    if (input.anchor !== undefined) {
      leafId = input.anchor;
    } else if (input.leafMtime === Number(stats.mtimeMs) && index.has(input.leafHint)) {
      leafId = input.leafHint;
    }
    const visited = new Set();
    for (let id = leafId; id !== null;) {
      const record = index.get(id);
      if (!record || visited.has(id) || (record.parentId !== null && typeof record.parentId !== 'string')) {
        throw new ReadFailure('corrupt');
      }
      if (offsets.length >= input.maxEntries) throw new ReadFailure('limit');
      visited.add(id);
      offsets.push(record.offset);
      id = record.parentId;
    }
    offsets.reverse();
  } else if (input.anchor !== undefined) {
    throw new ReadFailure('corrupt');
  }
  index.clear();
  const positions = new Map(offsets.map((offset, index) => [offset, index + 1]));
  const records = [header];
  await scan(
    file,
    length,
    (offset) => positions.has(offset),
    (offset, line) => {
      const entry = parseLine(line);
      if (!entry) throw new ReadFailure('corrupt');
      records[positions.get(offset)] = entry;
    },
  );
  if (version < 3) {
    const { migrateSessionEntries } = await import(input.sdkEntry);
    migrateSessionEntries(records);
  }
  const entries = records.filter((entry) => entry.type !== 'session');
  if (version >= 2) return { entries, leafId, sessionId: header.id };

  // SDK v1 migration uses random IDs. Make read-only projections stable without rewriting the file.
  const ids = new Map(entries.map((entry, index) => [entry.id, `legacy-${index + 1}`]));
  const migrated = entries.map((entry) => ({
    ...entry,
    id: ids.get(entry.id),
    parentId: entry.parentId ? (ids.get(entry.parentId) ?? entry.parentId) : null,
    ...(typeof entry.firstKeptEntryId === 'string'
      ? { firstKeptEntryId: ids.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId }
      : {}),
  }));
  return { entries: migrated, leafId: migrated.at(-1)?.id ?? null, sessionId: header.id };
}

async function read() {
  let file;
  try {
    file = await open(input.path, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  try {
    // If another process writes during either pass, reread one coherent version within the same caller deadline.
    for (;;) {
      const before = await file.stat({ bigint: true });
      if (!before.isFile()) throw new ReadFailure('corrupt');
      let result;
      try {
        result = await selectedEntries(file, before);
      } catch (error) {
        if (!(error instanceof ReadFailure) || error.code !== 'corrupt') throw error;
        if (!sameVersion(before, await file.stat({ bigint: true }))) continue;
        throw error;
      }
      if (!sameVersion(before, await file.stat({ bigint: true }))) continue;
      const fileIdentity = `${before.dev}:${before.ino}:${before.birthtimeNs}`;
      const fileVersion = `${fileIdentity}:${before.size}:${before.mtimeNs}:${before.ctimeNs}`;
      return { kind: 'read', ...result, fileIdentity, fileVersion };
    }
  } finally {
    await file.close();
  }
}

/** Screen out values that cannot fit before asking V8 to allocate the serialized buffer. */
function checkTransportSize(value) {
  let remaining = input.maxTransferBytes;
  function visit(item) {
    remaining -= typeof item === 'string' ? item.length + 1 : 1;
    if (remaining < 0) throw new ReadFailure('limit');
    if (Array.isArray(item)) {
      for (const element of item) visit(element);
    } else if (item && typeof item === 'object') {
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        visit(key);
        visit(item[key]);
      }
    }
  }
  visit(value);
}

try {
  const result = await read();
  if (result.kind === 'read') {
    checkTransportSize(result);
    const encoded = serialize(result);
    if (encoded.byteLength > input.maxTransferBytes) throw new ReadFailure('limit');
    const transferred = Uint8Array.from(encoded);
    parentPort.postMessage({ kind: 'read', data: transferred.buffer }, [transferred.buffer]);
  } else {
    parentPort.postMessage(result);
  }
} catch (error) {
  const kind = error instanceof ReadFailure ? error.code : error instanceof RangeError ? 'limit' : 'storage';
  parentPort.postMessage({ kind });
} finally {
  parentPort.close();
}
