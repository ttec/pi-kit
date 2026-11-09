# Voice contract artifacts

T01 publishes the shared **C-0** foundations and **C-H** bounded history contract. The source of truth is the Zod schema in `libs/shared/protocol/src`; the files in `v1/` are generated and must not be edited by hand. This package adds no HTTP route, reader, permission, provider session or audio transport.

`voice-contracts.ts` registers the owned boundaries. Each schema has an input and output JSON Schema (2020-12). The distinction matters for query defaults and normalization. Existing project and thread reference schemas are reused; history uses a byte-bounded extension of the existing thread reference. Labels, local filesystem paths and URLs are not history routing arguments.

## Generate and verify

From the repository root with its locked dependencies and supported Node version:

```sh
pnpm exec nx run shared-protocol:test
pnpm exec nx run shared-protocol:build
node scripts/voice-contracts.mjs
node scripts/voice-contracts.mjs --check
node --test scripts/voice-contracts.spec.mjs
```

The existing repository check runs the exporter tests and drift check after project builds. Check mode writes nothing. It rejects changed, missing and unexpected artifacts. Generation also refuses unexpected files instead of deleting them.

Generated JSON is checked out with LF line endings on every platform so file bytes and contract hashes remain stable on Windows as well.

`manifest.json` records artifact hashes and one hash per contract. The contract hash is SHA-256 of the exact UTF-8 schema-catalog file, one newline, and `JSON.stringify` of that contract's vectors as read from the generated `fixtures.json`. It therefore covers schemas, published limits, semantic obligations, acceptance/rejection examples and normalized outputs. Consumers pin the contract name, version and hash; a changed hash is reviewed before they update their pin.

## Semantic conformance

JSON Schema describes wire shapes. It cannot by itself enforce every Zod refinement, normalize values, authenticate a caller or inspect a stored branch. The catalogs list these additional obligations and `fixtures.json` is shared with future Python consumers. A valid fixture must parse to exactly `expected`; an invalid fixture must be rejected. Missing optional fields stay absent, not `null`.

- IDs, cursors, text and JSON messages have UTF-8 byte budgets. Unicode strings must not contain lone surrogates. Transport framing checks the raw byte budget before decoding; schema checks additionally bound parsed messages.
- ISO timestamps need UTC or an explicit offset and normalize to UTC without discarding fractional-second precision. Ranges are inclusive at `from`, exclusive at `to`. Equal bounds are valid empty ranges. Message-ID bounds are checked against the authorized source order by the reader, never sorted as strings.
- Queries trim outer whitespace, validate the code-point limit, then normalize NFC. The reader later applies Unicode 16.0 default case folding and literal matching. Regex-shaped query text remains literal. Context defaults to one item on each side.
- History preserves projected IDs, roles, source-entry identity and non-text placeholders. Search hits and their bounded context reference ordered, unique page items. An empty result has no next cursor.
- Tool pages contain only stored output. Their offsets count original stored code points, so exported redaction length does not determine `nextOffset`. Redaction across chunk boundaries, source lookup, access and prefix checks belong to the reader tasks.
- A typed failure is inside a correlated `v:1` reply. Outer HTTP authentication and validation failures remain the existing `Problem` contract. General session/revision conflicts can carry their respective typed context; all history failures and capability reads use the context-free variant. `HISTORY_CHANGED` instructs the consumer to restart history rather than combine snapshots.
- Capability DTOs describe versions and enabled operations/sources on an authenticated owner. They do not create authority, advertise every operation in the enum, or imply that an older peer supports new mutation routes. Future adapters advertise only implemented, authorized capabilities.

The fixture corpus is intentionally bounded; unit tests additionally exercise large byte/page limits. Cross-language consumers must enforce the catalog's semantic rules and the complete fixture corpus before enabling their boundaries. T23 introduces the locked Python harness; later contract owners add their schema and fixture registration before exposing operations. No handwritten Python model becomes a second schema authority.

The task follows ADR-0003 (work-session authority) and ADR-0027 (Zod-owned contracts). The accepted planning baseline is R3, SHA-256 `b120210752025c673ddeca009855902e26b71483b18b371639f74040f69bb763`.
