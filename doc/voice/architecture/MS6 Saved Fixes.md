# MS6 saved Voice fixes

Safety stash `cf4aa72` remains intact. Each tracked delta and its untracked source
is accounted for below. Python bytecode from the stash third parent is generated
cache data and intentionally excluded. Existing user files, rows, profiles and
witness files were not read, reset, migrated or deleted.

The saved audio behavior, target-change feedback/history, question handoff,
preferences and UI corrections are restored on the final async baseline. Saved
strict-delivery receipt assertions in the removed separate panel are superseded
by the simplified delivery contract; ordinary result/question correlation remains.
Generated contracts are exported from source with C-D/C-L v2 retained, and the
Python pins follow the exported manifest rather than the saved v1 pin patch.

| Saved path | Treatment |
| --- | --- |
| `apps/backend/src/db/voice-history.repository.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/db/voice-session.repository.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/db/voice-work-assignments.repository.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/pipecat-live-adapter.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-catalog.controller.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/voice-catalog.service.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-chats.service.spec.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/voice-chats.service.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-live-plugin.service.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/voice-live.service.spec.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-live.service.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-work-actions.service.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/work-routing.service.spec.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/work-routing.service.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/desktop/src/main.ts` | Reapplied; current async/version integration retained. |
| `apps/desktop/src/managed-pipecat.spec.ts` | Reapplied; current async/version integration retained. |
| `apps/desktop/src/managed-pipecat.ts` | Reapplied; current async/version integration retained. |
| `apps/renderer/src/app/panel-switcher.spec.ts` | Reapplied; current async/version integration retained. |
| `apps/renderer/src/app/panel-switcher.ts` | Reapplied; current async/version integration retained. |
| `apps/renderer/src/app/voice-chat-manager.ts` | Reapplied; current async/version integration retained. |
| `apps/renderer/src/app/voice-shell-catalog.ts` | Reapplied; current async/version integration retained. |
| `doc/api/openapi.yaml` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `doc/voice/contracts/v1/c-h.schemas.json` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `doc/voice/contracts/v1/c-l.schemas.json` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `doc/voice/contracts/v1/c-p.schemas.json` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `doc/voice/contracts/v1/manifest.json` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/chat/data/src/lib/voice-chat/audio/voice-audio-link.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/data/src/lib/voice-chat/with-voice-conversation.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/feature-voice/src/lib/voice-conversation-view.spec.ts` | Adapted to current async APIs and simplified delivery contract. |
| `libs/chat/feature-voice/src/lib/voice-profile.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/feature-voice/src/lib/voice-transcript.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/feature-voice/src/lib/voice-view-ports.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/feature-voice/src/lib/voice-work-activity.ts` | Adapted to current async APIs and simplified delivery contract. |
| `libs/chat/feature-voice/src/lib/voice-work-panel-state.ts` | Reapplied; current async/version integration retained. |
| `libs/settings/api/src/index.ts` | Reapplied; current async/version integration retained. |
| `libs/settings/feature-settings/src/lib/voice-threads-section.spec.ts` | Reapplied; current async/version integration retained. |
| `libs/settings/feature-settings/src/lib/voice-threads-section.ts` | Reapplied; current async/version integration retained. |
| `libs/shared/api/src/generated/index.ts` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/shared/api/src/generated/sdk.gen.ts` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/shared/api/src/generated/types.gen.ts` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/shared/i18n/src/lib/translations/de.json` | Adapted to current async APIs and simplified delivery contract. |
| `libs/shared/i18n/src/lib/translations/en.json` | Adapted to current async APIs and simplified delivery contract. |
| `libs/shared/protocol/src/chat-history.ts` | Reapplied; current async/version integration retained. |
| `libs/shared/protocol/src/voice-catalog-rest.ts` | Reapplied; current async/version integration retained. |
| `libs/shared/protocol/src/voice-contract-hashes.generated.ts` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/shared/protocol/src/voice-plugin.ts` | Reapplied; current async/version integration retained. |
| `libs/shared/protocol/src/voice-profile-transport.ts` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/tests/test_realtime_profile.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_live/pipeline.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_modular/pipeline.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_realtime/pipeline.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_transport/contracts.py` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `plugins/pipecat/voice_transport/profile.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_transport/work_actions.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_transport/work_feedback.py` | Reapplied; current async/version integration retained. |
| `scripts/backend-runtime.cjs` | Already preserved by main; optional ws accelerators stay external. |
| `libs/settings/api/src/lib/voice-host-preferences.ts` | Restored from stash third parent; preferences editor used by saved UI. |

## Source verification

- Backend production TypeScript: zero diagnostics (`ms6-production-types.txt`).
- Fresh shared-protocol build and selected C-H/C-P/C-L export/check passed.
- Fresh generation-only backend bundle, OpenAPI/complete SDK generation and byte comparison passed.
- Pipecat contract tests: 9 passed. Work-action tests: 23 passed, 5 dependency skips.
- Managed Pipecat fixed diagnostic tests: 6 passed. Translation consistency passed.
- Real installed-SDK queue and attachment suite: 6 passed initially, 2 timing failures;
  those 2 passed a focused recheck with a 30-second test/60-second setup timeout.

These checks do not establish Windows package readiness or audible quality. The
older async fixtures and manual checks remain separate MS6 obligations. Git's hook
shell cannot locate pnpm; the established local hook skip accompanies explicit
scoped formatting/verification. No runtime guard was bypassed.

## Async fixture verification

Verified storage/configuration/thread fixtures and the restored UI specs are saved
in `408385f`. They retain wrong-connection and rollback checks, real old/new data
fixtures, session-file and worktree compatibility, controlled concurrency, access
revocation and cancellation. Temporary Git repositories set their own LF option;
no global Git settings changed. The old encrypted in-place-upgrade test was
replaced with non-destructive refusal and plain-profile migration/data retention.

The question integration uses main's existing one-run-per-thread admission seam.
After the first answer consumes its dialog, another concurrent observation can
report unavailable; C-L does not promise a retained identical answer receipt. The
original run, interrupt, question and Voice destination remain asserted, with one
runner admission and one answer. Async work-event publication is awaited before
checking replay/presentation. All three event integration cases pass across the
focused runs (`ms6-event-final-recheck.txt`, `ms6-answer-exclusion-recheck.txt`, and
the foreign/stale case in `ms6-final-four-groups.txt`).

A real expiry test found that main's AsyncSqlite does not enable FK cascades for
Voice receipt pruning. Source fix `9f0963b` explicitly removes orphan receipts;
its expiry test passed (`ms6-prune-test.txt`). No global DB setting or API changed.

Live fixtures and the final normal Windows build remain under verification.


## Final Work integration corrections

The remaining Live fixtures exposed two real integration defects. Work validity
checks now have an explicit Promise-capable lease, awaited through the existing
Work consumers and title/worktree mutation owners. Per-audio callback identity
checks remain synchronous. After awaited grounding, the existing per-turn action
cache is rechecked before mutation so concurrent callbacks join the same host
action promise without overwriting its result. This does not wait for Work model
completion or introduce a persistent delivery guarantee.

Ordinary Voice admission appends one unknown handoff note in its existing
transaction. Newer delivery observations revise that same saved-chat row after
the original Voice session ends. New writes require an explicit version-2 handoff;
untagged v1 rows remain read-only with their original status meanings. C-H is
published as version 2, C-L embeds the new shape, and generated hashes and Python
pins were refreshed from the exporter. Global v1 delivery status and request
versions remain unchanged.

The final focused Live cases passed, including concurrent callback replay,
exactly one creation, and stale async target checks producing zero admissions,
zero dispatches and no handoff-history mutation. The saved-session regression
passed with one retained unknown note, an observed replay, a submitted update on
the same row after session replacement, and rejection of the old transcript.
Protocol history/core tests passed 22/22; fresh Python contract tests passed 9/9.
All Live cases are accounted across retained runs: 63 automated passes and four
existing Python-dependent skips. Earlier concurrent-build runs had intermittent
history-stage startup failures; focused serial retries passed without changing
authorization or deadlines. Their underlying timing cause was not established.
Temporary diagnostics were removed. Normal Windows packaging and fresh API/SDK
consistency remain separate checks below this source checkpoint.


The final copy-path audit also propagated the same async Work guard through
Threads fork/clone/adopt and the host-side SDK file helpers. The focused boundary
mock asserts an async denial reaches no SDK fork/open/name mutation and leaves
source bytes unchanged; it is not another real SDK verification. That case and
the two concurrent host-action replay cases passed (3/3, no unhandled errors).
The post-grounding cache check now precedes even clarification-state mutation.
The normal build's initial two TypeScript narrowing errors were corrected by
re-reading the existing declared mutable AcceptedWorkTurn field. All prerequisite
outputs remain valid; the final backend target is forced fresh for this source
checkpoint with normal typechecking, followed by API/SDK export and packaging.


## Windows package result

The final normal backend target passed with full typechecking after the source
checkpoint. Renderer AOT, desktop and both CLIs passed normal production builds;
fresh full OpenAPI/SDK generation and byte consistency passed. The unsigned
Windows x64 package and exact built revision/hashes are recorded in
[MS6 Windows Test Package.md](MS6%20Windows%20Test%20Package.md).

The first direct electron-builder invocation omitted the repository config and
began preparing root SQLite. Only its verified owned process tree was stopped;
no output folder had been created. The affected Windows x64 native retained its
Nov25 timestamp and SHA-256 `e8898fd92aebbecdc946c14e2a9f9c481946de3cbde1ebc3c647c02892640598`,
matching the validated staged original. No extra local build native existed,
and a Node24 in-memory SQLite query passed. Source, versions, lock and patches
were unchanged. The corrected builder explicitly imported the repository config,
kept `directories.app=dist/package`, `npmRebuild=false` and the existing afterPack
hook, and overrode only the separate output and unsigned test resource setting.
It passed; all 28 packaged native hashes match the pre-pack tree, contract
manifest matches, and ASAR metadata/entries match the staged shell.
No incorrect partial output was mixed in, and no application UI was launched.

The original saved-fixes stash `cf4aa72` remains retained. Graphify stash
`5e7be1f` remains deferred to MS7, after joint acceptance; it was not restored.
