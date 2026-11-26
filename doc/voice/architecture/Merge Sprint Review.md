# Merge Sprint review packet

Prepared for joint MS7 acceptance on 26 November 2026. This is a factual summary
of the implemented changes and retained verification; it is not an additional
source-quality or specialist review. No new tests, builds or Graphify analysis
were run to prepare it.

## Decision requested

Accept the integrated Work/Voice implementation and the recorded limits below,
with manual listening and application checks still outstanding, then proceed with
the existing code-only Graphify refresh. Alternatively, identify a concrete
correction required before acceptance. Graphify remains pending until that joint
decision; no setup has been restored or executed.

## Revisions and scope

- True implementation baseline: `75997fbec81906e42557cfd28db0263b312be42a`,
  the real main merge recorded as an unfinished, non-runnable basis.
- Final application source and Windows build revision:
  `37eb59598a1e25a7ebf9141e905c5f6bdbd66597`.
- Documentation checkpoint used for this packet:
  `df48216833ede1570c1c5e33d68f003837636cbd`.
- Preserved comparison snapshot: `504dcbf0fb33ccf25101e7194aa04098faaeb378`,
  explicitly an unfinished, non-working merge snapshot. It is not the true base.
- Paused draft `433e525cc8dad96e9f9111fc53dbc1545728893d` and safety stashes
  `cf4aa72` (saved Voice fixes) and `5e7be1f` (Graphify setup) remain retained.
  No claim is made that a separately mentioned earlier backup exactly represents
  the start of this sprint.

The committed diff from the true base to the documentation checkpoint contains
232 files, 42,328 insertions and 47,893 deletions. The comparison with `504dcbf`
contains 236 files, 29,242 insertions and 55,431 deletions. These are raw Git line
counts, including regenerated API/contract output and adapted/retired tests; they
are not measures of feature size or verification coverage.

The real merge already exists at `75997fb`; MS7 does not need to fabricate another
merge commit. The final review documentation is a separate ordinary commit.

## Implemented task checkpoints

| Task | Commits | Result |
| --- | --- | --- |
| MS1 | `15c1ff1`, `ff27b63`, `7bc3e40`, `6abab0a`, `ba942fa` | Simplified C-D/C-L v2, stable request identity, ordinary Work prompt/queue path and coordinated consumers; retired strict delivery proof machinery. |
| MS2 | `ec48805`, `0f58958` | Removed Voice witness/enrollment, permanent EXCLUSIVE/profile ownership startup gates and the obsolete setup CLI. |
| MS3 | `ab3f116`, `ac3085d`, `f763389`, `08f991c`, `a11071b` | Awaited Voice storage/configuration/history/live callbacks on main's async storage; retained immediate session/audio invalidation. |
| MS4 | `5896256`, `fc506e3`, `3dbd1cb` | Shared session-file helpers, thread/copy/worktree integration, result/question return, ordinary restart abort and awaited peer/history authority. |
| MS5 | `407266f` | Regenerated integrated OpenAPI, complete client SDK and remote routes; repaired the exact locked local SDK installation without changing lockfile or dependency versions. |
| MS6 | `e607596`, `9f0963b`, `408385f`, `fbc31d9`, `386b665`, `4ec899d`, `37eb595`, `df48216` | Accounted for saved fixes, restored audio/preferences/target feedback, adapted async fixtures, fixed receipt pruning and awaited Work guards, versioned handoff history, generated contracts and produced the separate Windows test package. |

[MS6 Saved Fixes.md](MS6%20Saved%20Fixes.md) accounts for all 56 tracked stash
paths and the third-parent source `voice-host-preferences.ts`. The saved stash
itself was not dropped. Older task-by-task limitations in the integration log are
historical checkpoints; the final build and test results below supersede their
then-open SDK/build blockers where explicitly stated.

## Resulting behavior and cleanup

A Voice assignment carries the host's stable request ID, original text and exact
Work destination through ordinary dispatch/queue input and feedback. A repeated
admitted call or UI reconnect reads known status; it does not automatically send
again. Explicit resend keeps the same identity and can duplicate effects. A new
instruction to continue aborted Work gets a new ID and uses saved history.
Queued/submitted describes handoff acceptance, not model or tool completion.
Results/questions remain bound to their actual Work origin and destination Voice
chat rather than whichever thread is currently selected.

New saved handoff notes are explicitly version 2. Admission records unknown;
queued/submitted observations revise the same row, including after the original
Voice session ends. Untagged legacy rows remain read-only with their old meanings,
including visible. The global v1 primitive was not weakened. C-H2, C-L2 and C-D2
require matching advertised versions/hashes and consumers; persisted-row reading
does not create a remote legacy mutation fallback.

Removed code includes strict SDK fences/artifacts/verification, deterministic
retry and tracked-queue proof protocols, continuity witness/enrollment, exclusive
Voice startup ownership, obsolete outbox/delivery proof consumers, setup CLI,
configuration/API/UI surfaces, tests and generated claims for those retired
features. Source contracts and generated artifacts were changed together rather
than leaving disabled proof infrastructure behind.

Concretely retained behavior and data:

- Ordinary authentication, peer/thread access, sandbox and confirmation rules,
  thread run exclusion, cancellation and encrypted-original refusal/recovery.
- Main's async event log and ordinary abort-on-backend-restart semantics, saved
  session history, extracted session-file helpers, copy/worktree behavior and
  special Room/background recovery. Their integration was checked against the
  merge parents; no new recovery framework replaces those paths.
- Separate Promise-capable Work/turn checks and synchronous PCM runtime checks.
  Old generation transcript/audio is rejected; a post-await per-turn cache recheck
  joins ordinary concurrent callbacks without adding persistent execution proof.
- Existing migrations, old rows and user/witness files. No incidental reset,
  deletion, profile migration or credential inspection was performed. Saved
  copy/worktree receipts support publication compatibility, not delivery proof.
- Required credential-reference transactions, bounded event/question journals,
  ordinary input/session idempotency and live transcript/checkpoint completion.
  These retain concrete current consumers; they are not exactly-once promises.

No new search, assignment ownership/orchestration interface or reliability
framework was added. No push, release, signing, installation or installed-app
replacement was performed.

## Recorded automated evidence

These results are retained from their owning tasks; this packet does not imply
that they were all rerun together or add their overlapping counts into a new suite.

| Evidence | Recorded result |
| --- | --- |
| Final normal backend build | Passed with normal typechecking; final source target forced fresh while preserving its 11 completed prerequisites. |
| Renderer, desktop and both CLIs | Normal production builds passed (10 tasks); renderer AOT used the regenerated SDK. Existing optimization/budget/template warnings were not relaxed. |
| OpenAPI/SDK and contract generation | Full generation and byte consistency passed; C-H/C-L artifacts/hashes and matching packaged contract manifest passed. |
| Real installed SDK queue/attachment | All 8 cases passed across retained focused runs; earlier timing failures are recorded in the MS6 evidence. |
| Protocol history/core and Python contracts | 22 protocol cases and 9 fresh Python contract cases passed. |
| Affected Live cases | 63 automated passes, 4 existing Python-dependent skips; final copy-boundary/concurrent replay cases passed 3/3 without unhandled errors. |
| Python Work actions | 23 passes and 5 optional dependency skips. Skips do not verify their provider behavior. |
| Restored UI/i18n | 29 UI cases passed; translation check covered 5,058 English/German messages and 3,887 literal keys. |
| Earlier focused integration | MS4's 49 targeted cases and MS3's real DB/configuration/session, stale audio, async callback and 23 history paging/search cases remain recorded in the integration log. |
| Package content/native integrity | All 28 packaged native hashes match validated staging; ASAR has the expected seven shell entries, correct main/version and no accidental root repository/dependency tree. |

Detailed final logs are under `tmp/merge-integration/`, particularly
`ms6-normal-backend-final.txt`, `ms6-windows-components-build.txt`,
`ms6-handoff-api-consistency.txt`, `ms6-windows-package-final.txt` and
`ms6-artifact-verification.txt`. See the [Windows package record](MS6%20Windows%20Test%20Package.md)
for precise evidence and the manual checklist.

The initial direct builder invocation omitted repository configuration and was
stopped before native writes. SQLite was verified unchanged and an in-memory
query passed. The corrected invocation used explicit repository configuration
and separate unsigned output, then passed; no partial package was mixed in.

## Reviewable Windows artifact and remaining manual checks

The separate unsigned x64 unpacked artifact is app `0.95.1`, Electron `44.9.0`:

- Executable: `C:/Projects/pi-kit/worktrees/voice-chat/dist/ms6-windows-test/win-unpacked/pi-kit.exe`
- Executable SHA-256: `125f8b9ab0312f751b18192139d72f8256729e4403daf59f268796e49afdbd84`
- Manifest: `C:/Projects/pi-kit/worktrees/voice-chat/dist/ms6-windows-test/MS6-build-manifest.json`
- Manifest SHA-256: `f68c63941f66e30c4f9c8c004bdd91fca7a6524a543272704e53eab82d8b167f`

No application launch or manual listening was performed. Use the package record's
isolated-profile procedure: packaged runs require both `PI_KIT_SMOKE=1` and
`PI_KIT_DATA_DIR` pointing to a temporary test profile. Data-dir alone is ignored
for packaged isolation. Keep any resulting smoke token private; use temporary test
secrets and matching sprint peers. Keep the entire unpacked folder together.

Outstanding human checks are saved Voice resume/preferences; audible delegation,
results/questions and their origin after changing selection; microphone/barge-in
and stale audio/caption rejection; Work/Voice/Room coexistence; ordinary Work
restart and explicit continuation; credential/startup errors and English/German
controls. These are not established by compilation or package integrity checks.

## Residual limits for the acceptance decision

- Duplicate recognition is best effort. Explicit resend can repeat effects and a
  restored backup can lose observations/history. No at-most-once/exactly-once
  execution, backup continuity or model-compliance guarantee is claimed.
- Workspace-access removal is discovered through async maintenance and can be
  delayed by its scheduling. Actual session replacement/cancellation invalidates
  runtime/audio synchronously.
- Cold history-stage startup failures were observed under load. Focused serial
  retries passed; the cause is unproven. Startup reliability and audible quality
  are not claimed fixed or measured.
- The listed Python skips, normal build warnings and manual checks remain open.
  The unpacked artifact is unsigned and has test resource editing disabled; it is
  neither an installer nor a release.
- Mixed-version peers must refuse unsupported capabilities; no legacy mutation
  fallback is promised.

## Graphify after acceptance: existing setup only

Read-only preparation located the existing setup in the third parent of safety
stash `5e7be1fc3b6a680a46b28ccd11269a17613ac1d6`: local Graphify skill version
`0.9.115`, `.graphifyignore` and its original architecture-navigation guidance.
The tracked stash delta adds `graphify-out/` to `.gitignore`. Selectively restore
those setup assets without replacing current `AGENTS.md` instructions or applying/
dropping the whole stash. Preserve the safety reference. No graph/setup was restored
while preparing this packet.

No launcher/environment exists at the checked Voice worktree or exact parent-root
`tmp/graphify-venv/Scripts/graphify.exe` paths. After acceptance, recreate the
existing local dependency environment if it is still absent, from the pinned setup:

```powershell
python -m venv tmp/graphify-venv
& ./tmp/graphify-venv/Scripts/python.exe -m pip install 'graphifyy[sql]==0.9.115'
$env:GRAPHIFY_BACKEND = 'none'
$env:GRAPHIFY_QUERY_LOG_DISABLE = '1'
$env:PYTHONUTF8 = '1'
& ./tmp/graphify-venv/Scripts/graphify.exe extract . --code-only
& ./tmp/graphify-venv/Scripts/graphify.exe cluster-only .
```

Run from `C:/Projects/pi-kit/worktrees/voice-chat` on the accepted source. This is
the preserved local structural workflow, with no LLM/stronger model. Do not switch
to the generic semantic pipeline, provider-key extraction, watch mode, hosted
service or a replacement indexing technology. The pinned package's runtime has
not yet been exercised in this worktree.

Scope is authored code under `apps`, `libs`, `packages`, `plugins`, `scripts`,
`tools`, `tests`, `e2e` and `examples`. The preserved ignore file excludes root
content outside those directories, dependencies, builds/output, fixtures/vendor,
generated code, caches, databases, environment files, secrets and credentials.
Architecture documentation in `doc/` remains a direct-reading source, not a
semantic graph corpus.

Record the accepted commit, actual root, package version, commands and exclusions;
verify `built_at_commit` and manifest coverage against the accepted revision and
any source changes. Label outputs as local architecture-navigation artifacts,
not runtime/security proof or evidence of new search features. Graph refresh and
manual acceptance outcomes must be reported separately from this pending packet.
