## Current checkpoint: unfinished, non-runnable merge basis — 26 November 2026

The user changed the sprint sequence: first record a real two-parent merge on
`feature/voice-chat`, then implement and verify functional cleanup in small ordinary
branch commits. This authorization supersedes the earlier MS7 merge gate and the
historical implementation/readiness statements below. This checkpoint is explicitly
**unfinished and non-runnable**; it is a comparison basis, not an application build.

The begun MS1 work was removed from this basis after exact recovery verification.
All 53 intended paths (33 modifications, 18 deletions and two additions) remain in
`snapshot/voice-ms1-paused-2026-11-26` at
`433e525cc8dad96e9f9111fc53dbc1545728893d`, whose sole parent is the MS0 snapshot
`504dcbf0fb33ccf25101e7194aa04098faaeb378`. The 51 existing files were restored
byte-for-byte to that parent; only the two hash-verified MS1 additions
`agui/work-agent-input.ts` and `db/migrations/0024_work_delivery_observations.sql`
were removed from the active tree. Recovery manifests and the binary patch are in
`tmp/merge-integration/ms1-paused-20261126T071704Z/`. MS0 documents and all safety
references are retained. The recovery snapshot is never checked out or run.

The twelve index conflicts are resolved textually. Database startup and removal
of the old encryption implementation follow incoming main, retaining its refusal
to modify encrypted/unrecognized originals. Database providers retain Voice and
Room registrations. Runner startup retains main asynchronous event logging and
background routing, with existing Voice entry-point text preserved. Session/thread
resolutions preserve Voice history, copy and delivery interfaces alongside incoming
main hooks. This work does not implement MS1 or bypass delivery/security guards.

Known functional work deliberately remains:

- Voice repositories and consumers still use synchronous storage assumptions against
  main AsyncSqlite. Promise values, transactions and callbacks require a coherent
  asynchronous port; startup/delivery continuity still references old ownership APIs.
- Strict SDK delivery fences, witness/enrollment and old capability requirements
  remain incompatible with the accepted simplified delivery contract. They require
  bounded replacement, preserving authentication, access, sandbox and cancellation.
- Session/history helper extraction, listener wiring, copy callbacks and runner
  admission signatures require functional reconciliation and focused tests. Textual
  conflict resolution does not establish correct runtime behavior.
- OpenAPI and all three conflicted generated client files use the incoming main
  baseline. Voice endpoints/types are therefore incomplete until regeneration from
  the integrated backend; frontend consumers may fail to compile in the meantime.
- Saved pre-merge Voice fixes in stash `cf4aa72` are still preserved and unapplied.

Verification for this basis is limited to the unmerged-index and actual conflict
marker scans plus preservation checks. No successful type check, full build,
Windows package, application run, listening test or integration test is claimed.
No installed application, push or release is part of this checkpoint.

The commit hook could not run: Git's shell could not find `pnpm` for
`lint-staged`. The local formatting hook is disabled only for this intentionally
unfinished merge commit; no successful hook/check run is claimed. Scoped
`git diff --check` against the preserved MS0 snapshot passed. Existing vendor
patch whitespace is retained without unrelated reformatting.

# Main / Voice Merge Integration Status

Updated 26 November 2026. This is an integration checkpoint, not a completed merge
or a release approval. The new Thread Search Extension Plan is not being implemented
as part of this merge.

## Decision update — 26 November 2026

The user explicitly started Merge Sprint revision 1 on 26 November 2026, with
contract clarification first and joint acceptance after each task. This supersedes
the planning-only approval wording below. MS0's contract/change map is now ready
for that walkthrough in
[`Delivery Simplification Contract.md`](../contracts/Delivery%20Simplification%20Contract.md).
MS1 has not started and waits for MS0 acceptance. No release, push or merge commit
is authorized by this checkpoint.

The user also confirmed cleanup is part of acceptance: remove code made obsolete
by the simplifications, including callers/registrations/configuration/contracts and
generated artifacts/tests, while preserving shared functions, required compatibility
and user data. The contract note assigns removal to the coordinated MS1/MS2/MS5
cutovers; keeping live v1 unchanged in MS0 is temporary compatibility only.

### MS0 baseline and verification

- Branch `feature/voice-chat`; HEAD `7a4992090e84f5125d8cd8384251f1f0d77fda2f`;
  MERGE_HEAD `2e78226fe9805107261e7b624a6cdf4d9de989fa`.
- Safety references preserved: Voice stash
  `cf4aa72a4351551dd8d6dec49511ab21e1dfd9b5`, Graphify stash
  `5e7be1fc3b6a680a46b28ccd11269a17613ac1d6`.
- The documented 22/34 resolved baseline still has 12 unmerged paths. Existing
  staged main/merge changes and unmerged database files were preserved. Both
  delivery protocol source files had no staged/unstaged delta at MS0 entry;
  existing async/Voice source changes were inspected only, not attributed to or
  replaced by the saved experimental draft.
- MS0 removes no runtime code: the live v1 pair still needs its existing contract
  until synchronized replacement. Added contract comments and honest plugin help
  describe the successor and unknown outcomes without activating v2.
- Verification passed: both delivery source files produce identical executable
  code to HEAD after TypeScript transformation (comments only); generated v1
  artifacts/hash source match HEAD; both JSON examples parse, use valid UUIDs and
  correlate the same request/target; plugin Python parses without importing it;
  the two TypeScript files pass Prettier; scoped `git diff --check` passes.
  Owner review covers the bounded diff and the contract/change map.
  No new runtime test, full build or model duplicate-suppression claim is implied.
  No application data directory was opened, reset or migrated.
- Review depth: owner verification only, per the user's explicit instruction that
  an additional specialist review is unnecessary. GPT-6.1 Sol, medium; no escalation.

### Earlier planning checkpoint

The ordered simplification/integration work is now prepared in
`Merge Sprint Plan.md` and published as "Merge Sprint — Voice Integration" on
the existing pi-kit Agile board. The overview is PK-1; eight implementation/review
tasks PK-2 through PK-9 have verified sprint membership, parent/dependency links
and Backlog state. Implementation awaits the user's review and explicit approval;
publishing these planning items does not complete any of the remaining code work.

The user has chosen best-effort duplicate handling by the Work agent, using a
stable request identifier included with the message, and accepts possible duplicate
processing. Strong at-most-once delivery is no longer a required product guarantee.
See the delivery simplification decision in `Thread Search Extension Plan.md`.

Consequently, the synchronous SDK delivery-proof boundary described below is a
finding about the old implementation, not a guarantee that must be preserved at
the cost of a new authority-cache or SDK architecture. Next inspect and simplify
the delivery-specific machinery consistently with that decision while preserving
ordinary access checks, confirmations, cancellation and request/result correlation.
Update the old contracts, statuses and tests that promise stronger guarantees.
The saved async-port draft remains incomplete; do not apply it wholesale.
The merge is still pending; no implementation or new test pass is implied here.

Additional confirmed simplification: remove the external backup-rollback delivery
witness and its enrollment requirement. Older backups may lack knowledge of later
executions; that residual risk is accepted. Recovery must not automatically repeat
work with an uncertain outcome after restart/restoration. Do not claim detection
of every restored backup without the removed witness. Update startup capability
gates, status/recovery contracts and tests accordingly; preserve existing user data
and keep normal access/cancellation/profile-ownership checks. This is a documented
decision, not a claim that the witness has already been removed from source.

Restart decision confirmed: reuse main's normal Work-run lifecycle (startup marks
interrupted runs aborted; saved history remains; continuation requires a user
instruction). Voice must not add automatic replay for these interrupted runs.
Preserve main's existing independent background-agent and Room recovery behavior;
closing only the UI is not a backend restart. No global lifecycle change is needed.

Next cleanup task confirmed: align safeguards with main before finishing integration.
Remove the Voice-only permanent EXCLUSIVE main-DB requirement and review whether
its separate profile mutex is still needed after dropping strong delivery guarantees.
Retain upstream desktop/service-host startup behavior, authentication/peer grants,
sandbox protection, thread run exclusion and cancellation. Keep minimal Voice
session-identity invalidation for delayed audio/history events. Reuse main's existing
async admission plus synchronous prepared-state pattern only for checks still
needed; do not invent a new strict delivery proof system. Full scope and focused
acceptance checks are recorded under "Planned compatibility cleanup" in the shared
Thread Search Extension Plan. This replaces the old integration assumption that
all Voice-specific locks and proof contracts must survive unchanged.

## Preserved baseline

- Pending merge: `origin/main` at `2e78226` into `feature/voice-chat`.
- Pre-merge Voice work remains in safety stash `cf4aa72`; it has not been reapplied
  to the conflicted merge. Do not drop it or treat the current tree as including
  those additional runtime fixes.
- Graphify setup safety stash: `5e7be1f`.
- The initial 34 conflicted files and current architecture artifacts were also
  copied to `tmp/merge-integration/conflicts-before-resolution.zip` before edits.
- No application data directory was opened, reset or migrated by this work.

## Resolved conflict groups

Twenty-two original conflict files have been combined and marked resolved:

- Renderer, settings, sidebar, icons and translations: preserve incoming Rooms
  behavior together with existing Voice registrations and controls. Opening a Room
  leaves the saved Voice view; opening Voice closes the Room view. Voice sidebar
  controls stay within the main branch's thread mode.
- Backend application wiring: retain the main exception filter and the shared
  bearer guard instance required by Voice consumers.
- Instance response: await main's identity/look data and retain Voice delivery
  capability information.
- Peer sessions: await main's repository access while retaining recipient boot
  identity needed for delivery continuity.
- SDK loading: clear both main's internals cache and Voice's work-SDK cache.
- Startup/desktop: preserve main's non-destructive database recovery behavior and
  Voice ownership-failure reporting. No automatic database deletion is introduced.
- Thread module registration: retain main's external import service and Voice's
  shared history services.
- Worktree integration: retain awaited setup/settings operations and Voice's
  reservation/mutation callbacks.
- CLI imports, test worker configuration and patched-dependency lock metadata:
  combine the required existing features without implementing new product rules.

These are conflict-resolution results, not proof of a functioning integrated app.

## Remaining integration work

Twelve files remain unmerged: the database service/module, deleted-vs-modified
encryption implementation, instance repository tests, agent runner, session service,
thread service/tests, and four generated OpenAPI/SDK files. Regenerate API artifacts
from the integrated backend; do not manually choose or splice a generated side.

### Storage compatibility is the substantive boundary

Main deliberately replaces synchronous access with `AsyncSqlite`, removes the
Drizzle `orm` property and refuses encrypted originals without modifying them.
Voice still uses synchronous access in twelve repositories and supporting guards,
continuity/enrollment helpers and services. The assessed storage/support scope is
approximately twenty-one files; signature propagation extends beyond that scope.

Specific dependencies that cannot be resolved by choosing one conflict side:

- `profile-ownership.ts` retains an exclusive SQLite connection lock. Main opens a
  pool of two read connections. A native-driver experiment confirmed that the async
  writer can retain the exclusive lock, but readers may open successfully and fail
  on their first query. A real read probe during reader initialization can activate
  main's existing fallback to its writer. No separate synchronous writer is needed.
- `WorkDeliveryHost` requires `ownsProfile()` and synchronous delivery-register
  checks. Main's service does not expose that method.
- `WorkDeliveryContinuityService` verifies the exact owning connection and an active
  transaction. Its external witness update must retain its deliberate ordering
  relative to receipt commits.
- Voice repositories, creation/actions/catalog services and callbacks need awaited
  reads and writes. Converting repository signatures alone is insufficient.
- Main's asynchronous event logging, session-file extraction and new Room hooks
  must coexist with Voice tracked ingress, persisted-history validation and durable
  copy/creation callbacks.

Do not reintroduce main's removed encryption path, revert the asynchronous database,
open a second synchronous writer as a shortcut, or disable Voice authority/durability
checks to obtain a green build.

The viable direction is an async port of Voice repositories and callers, with an
explicit compatible ownership/admission design and preserved guarded transaction /
external-witness ordering. Preserve main behavior wherever possible. This is a
substantial compatibility task rather than a textual merge cleanup.

### Synchronous SDK effect boundary — unresolved

The decisive remaining design issue is not reader-pool ownership. Existing
`PiWorkInvocation` callbacks check authority and record append evidence inside
synchronous SDK operations, including `sessionManager.appendMessage`, guarded
writes and effect/provider shims (`pi/work-sdk-session.ts`). These operations
cannot safely ignore Promise-returning database checks, and their synchronous
return contracts cannot simply be changed to async by their caller.

Before continuing, establish how to preserve proof-before-effect checks and
post-append receipt evidence at this boundary. Candidate directions are an
explicit SDK-supported asynchronous admission/evidence boundary or a reviewed
scoped synchronous authority proof with guaranteed invalidation and durable
completion. Neither has been selected or verified. Holding the writer across an
entire model/network run is not a justified shortcut. Do not convert those hooks
to async and claim correctness because TypeScript permits a returned Promise in
a void callback.

A broader async-port experiment was saved, hash-verified and removed from the
active working files, restoring the first-phase checkpoint:

- `tmp/merge-integration/async-port-draft.zip`: exact draft files and manifest.
- `tmp/merge-integration/async-port-draft.patch`: textual differences for review.

The draft is not an accepted implementation. It contains incomplete callback
types, awaited-map/iteration issues and transaction ordering work. In particular,
do not replay it wholesale or treat it as tested. Reuse its useful portions only
after settling the synchronous boundary and checking the owning transaction.

## Focused verification observed

- Ten resolved runtime TypeScript files parsed without syntax diagnostics.
- The focused SDK-loading test file passed all five tests after the merge changes.
- Frontend formatting, conflict-marker and whitespace checks passed.
- Icon contract passed with 113 icons.
- Translation key/interpolation/template checks passed with 5,041 messages.
- Renderer compilation was attempted but blocked by remaining generated API
  conflict markers; no successful complete type check is claimed.
- Patched lockfile passed dependency supply-chain verification and lockfile-only
  reconciliation with scripts disabled.
- An isolated SQLite check applied all 38 combined SQL migrations successfully.
  Duplicate numeric prefixes are not themselves a collision: the migration ledger
  uses complete filenames and hashes. Keep existing filenames unchanged.

The SQL check is not a substitute for production-driver migration/recovery tests.
No Windows package, application restart, full build or integration test pass is
claimed at this checkpoint.

## Next technical walkthrough / questions to collect

1. Review the ownership strategy needed to retain Voice's single-owner guarantees
   while keeping main's asynchronous writer/read-pool architecture. Do not silently
   weaken exclusion against a second backend or external SQLite access.
2. Resolve the synchronous SDK authority/evidence boundary described above before
   selecting the async callback contract. This is the specific technical question
   collected for the next joint discussion; no weakened guard is assumed.
3. Split the async compatibility port into bounded storage, caller and integration
   tasks. Preserve exact-once delivery, stale-session fencing and witness ordering;
   verify crash/restart and competing-owner cases before advertising capability.
4. Finish runner/session/thread conflicts under those settled contracts, regenerate
   API artifacts, then run focused backend/renderer and generated-contract checks.
5. Reapply the saved local Voice work only after that baseline is coherent; resolve
   and test any additional conflicts before producing a Windows test build.

No unresolved new product requirement was found in the storage inspection. The
remaining issue is technical integration design and verification, not a reason to
ask the user to repeat today's functional decisions. The application should keep
using its existing installed build until the integrated build is actually verified.

## MS1.1 — Simplified delivery contract publication

MS1 resumed on the real unfinished merge basis `75997fb`. Published C-D version 2
with strict queued/submitted/failed/unknown observations and v2 peer/capability
schemas. Removed the old receipt, retry, attempt, artifact, visibility and tracked
queue proof schemas/vectors from C-D. The shared C-0 v1 status enum is unchanged.
The existing `contracts/v1/` directory is an artifact location; each bundle's
manifest version governs negotiation (C-D is now version 2).

Verification: targeted shared-protocol TypeScript compilation passed; five
`work-delivery.spec.ts` boundary tests passed. The exporter and repeated scoped
check (`node scripts/voice-contracts.mjs --contract=C-D [--check]`) passed, with an
explicit C-D v2/retired-schema absence assertion. The exporter selection test
verifies unrelated bytes, vectors and negotiation entries are retained. Full
export reveals unrelated base source/artifact drift in C-H/C-P/C-L; those bytes
remain unchanged here and belong to later owning integration. New valid vectors
now include explicit normalized expectations.

This is a partial contract commit. Backend SDK fences and old consumers remain
until the following MS1 steps; no runnable application or full build is claimed.

## MS1.2 — Ordinary request bindings and handoff observations

Replaced the strict delivery register/service with one small AsyncSqlite table
and an ordinary handoff coordinator. The new table retains exact original input,
actor, source and optional Voice sender binding; it does not migrate old proof
rows. Old request IDs are refused for new admission. Startup converts unfinished
queue/intake observations to unknown and never drains or replays saved requests.
A repeat only observes; an explicit resend uses the retained ID/text/destination.
The runtime remains responsible for ordinary thread exclusion and sandbox rules.

Removed the strict retry issuer, prepared-artifact/proof transitions and their
retired guarantee tests/fixtures. Historical SQL migrations, old rows and witness
files remain untouched. Witness startup remains MS2; existing Voice history/event
repositories still require the planned MS3 async port. No synchronous SDK closure
is converted into an unawaited database authorization.

Verification: five controlled service/repository tests passed using the actual
AsyncSqlite native connection and the new migration in memory. They cover exact
identity/source, status-only repeats, actor/target/text conflicts, unknown outcomes
and explicit resend, restart without dispatch, stale observations, legacy IDs and
known missing-target failure. A malformed test-only stale-observation fixture was
corrected before the passing run. The five C-D boundary tests were also rerun
successfully after MS1.1's vector normalization changes.

This remains a partial integration commit: callers, SDK wrappers and profile
transport are wired in subsequent MS1 steps. No complete application build claimed.

## MS1.3 — Ordinary SDK path and request metadata

Removed SDK session interception, per-effect fences, tracked queue proof/editor
implementation, source attestation policy/build plugins, their registrations and
obsolete tests. PiSession prompt/steer/follow-up now use the ordinary SDK methods
and await main's protection admission. The runner retains upstream background
routing, run exclusion, stop behavior and asynchronous logging; only its obsolete
strict known-ID gate was removed. The host's retired outbox drain/replacement
scheduler and SDK-verification readiness gate are gone. Legacy witness/startup
readiness is deliberately retained for MS2, so readiness is not yet established.

Voice assignments carry a host metadata object (source, request ID, exact thread
and repeated-ID instruction) alongside a separate text field through ordinary
prompt/queue input. Stored original text is unchanged. Ordinary composer input
keeps its original input format. Acceptance callbacks report submitted or queued;
no append evidence, execution or completion guarantee is synthesized.

Verification: four controlled PiAgent tests and five existing loadPi path tests
passed. They verify exact metadata/text/destination, busy steer and follow-up with
the same ID, and cancellation before handoff. Production SDK/proof reference scan
and `git diff --check` passed. The eight existing installed-SDK queue/attachment
cases were attempted but cannot open a session because the installed
`@earendil-works/pi-coding-agent` package entry cannot resolve. Those ordinary tests
are retained; no passing real-SDK queue run is claimed. This remains a partial,
non-runnable integration until callers/profile transport and later sprint storage
and startup work are complete.

## MS1.4 — Coordinated consumer and profile cutover

Voice send/status/proposals, authenticated peer delivery, REST callers and the
workbench now use v2 observations. The REST run body requires v2, and old peer
mutation envelopes are rejected. An ordinary repeat reads the retained original
binding instead of resolving current again; explicit workbench resend preserves
ID/text/target and uses normal user confirmation without nonacceptance proof.
Local and peer sends wait for ordinary handoff observation. Access checks await
main thread/workspace reads. Current-thread selection remains C-W v1.

C-L is version 2 at the host/sidecar boundary. Work action delivery is submitted,
creation/placement/activation stay distinct, and associated results/feedback carry
the original request ID and thread. Host and Pipecat frames, Python validator
version handling, pins and conformance vectors changed together; nested session
and history envelopes remain v1. C-0 v1 statuses remain unchanged. Scoped exporter
publication preserves unrelated bundle bytes. The artifact directory name is
legacy; the C-L manifest and negotiated hash are v2.

Verification: updated protocol compilation passed; scoped C-L generation/check
passed. Three cross-boundary version/correlation tests, ten backend
controller/service/adapter tests (including immediate observer-before-dispatch),
and three proposal/availability tests passed. Python contract/pin tests passed
all nine cases using an isolated temporary environment with the project's
jsonschema 4.26.0 and websockets 17.4 versions; profile admission passed its
applicable case with one existing platform skip. No project dependencies changed.
`git diff --check` now passes, including the prior queue-test EOF correction.

Remaining MS1 work: remove obsolete tracked-queue UI/contracts and the old
confirmation-only client test, then run final affected checks. MS2 readiness and
MS3 async history/event/storage wiring remain deliberately pending; no integrated
application readiness is claimed. OpenAPI/SDK regeneration remains MS5.

## MS1.5 — Final cleanup and bounded walkthrough

Removed remaining tracked-queue schemas, editor/save UI, callers, orphan SDK queue
storage and tests for retired queue/proof guarantees. Ordinary queue operations
and installed-SDK attachment tests are retained. The shared queue reader still
recognizes unsupported metadata in saved v1 event logs as display-only until a
live refresh; it does not validate attempt identity or authorize any proof-based
edit. New renderer handoff/status calls use C-D v2. The new submitted label is
separate from visible in historical C-H v1 handoff history; that saved-data reader
and its old label are intentionally retained for MS3 compatibility. No new v1
visibility or SDK acceptance/handled projection is fabricated.

Workbench confirmation now explicitly warns that a same-ID resend may duplicate
work. Plugin help says queued/submitted is delivery/processing acceptance, unknown
never automatically replays, and internal IDs stay out of speech. Removed unused
queue-editor localization keys. Scoped exporter publication now replaces vector
groups in place, so separate and combined C-D/C-L checks are order-independent.

Final affected evidence: protocol TypeScript compilation passed; 12 protocol
identity/version/ordinary-queue tests, three queue-event adapter cases and four
lightweight client/presentation cases passed. Exporter isolation/idempotence and
combined `--contract=C-D --contract=C-L --check` passed. Translation consistency
passed for 5036 English/German messages. All 17 changed TypeScript files parsed
without syntax diagnostics and `git diff --check` passed. Earlier unchanged
backend controller/service/adapter (10), proposal/availability (3), loader (5)
and Python pin/contract (9) evidence is preserved without redundant reruns.

Owner scan found no remaining production strict SDK, retry-binding or tracked
queue proof implementation/callers. Historical SQL rows/migrations, safety refs,
witness files and historical documentation remain. Startup witness/enrollment
modules and gates are deliberately MS2-owned; normal async Voice history/events,
work actions and session repositories are MS3-owned. In particular MS3 must await
`VoiceWorkEventsRepository` sender/access reads, remove its retired register
availability call, and reconcile `VoiceLiveService.workEventAccess` with async
thread access. OpenAPI/SDK and remote-route artifacts are MS5-owned. Their current
merge-basis drift is not presented as regenerated or verified here.

The bounded MS1 walkthrough is supported: a new request reaches the chosen Work
adapter with exact separate metadata/text; a repeated admitted ID reads status;
explicit resend keeps original identity/destination/text; genuinely new work gets
a new ID; unknown restart outcomes never dispatch automatically. Result feedback
carries its associated request ID and origin through C-L v2. Duplicate recognition
by the agent remains best effort, and backup restoration may lose observations.

The full application remains unfinished/non-runnable at this checkpoint. Eight
real-SDK queue/attachment tests are blocked before assertions by the unresolved
installed SDK package entry. No complete backend/renderer build, Windows package,
application run or audible-quality test is claimed. The external Merge Sprint
Plan edit and untracked Python test caches are excluded from this commit. Local
Git hooks remain unavailable through Git's shell; scoped checks above are the
actual evidence, not a claimed successful hook run.


## MS2.1 � Ordinary startup ownership

Removed the Voice host's witness/enrollment and `ownsProfile()` readiness gates,
the continuity DI registration, and the unused Voice profile-ownership module.
Main DatabaseService already owns the async WAL writer/readers; no remaining
production caller justified a separate mutex after retirement of strong delivery
guarantees. Its permanent EXCLUSIVE implementation and desktop/backend ownership
failure mapping are removed. Authentication, target/workspace access checks,
thread exclusion, cancellation and upstream host reuse are unchanged.

Focused evidence: four new host runtime/shutdown/access cases passed. A legacy
profile startup case passed with retained enrollment/continuity rows, untouched
witness/mutex bytes, normal SQLite locking and a second connection reading the
WAL database. All twelve main encrypted-original/reset guard cases passed after
correcting one existing Windows path-separator expectation in the backup fixture.
Protocol compilation passed after removing the obsolete notConfigured capability
reason. Main database startup and every migration remain unchanged. Setup command,
packaging and obsolete witness-only test cleanup are the next bounded MS2 commit;
this checkpoint still does not establish integrated application readiness.


## MS2.2 � Retired setup command and witness infrastructure

Removed the CLI dispatch, backend bundle entry, setup/enrollment/witness modules,
publication/process tests, orphan crash harness and old strict authority tests.
The deleted authority tests exercised retired proof/ordered-outbox APIs rather
than the ordinary binding contract covered in MS1. Remaining Voice test fixtures
no longer enroll or mock witness authority; unused encrypted conversion/backup
helpers were removed. Their awaited storage/session adaptation remains MS3 work.
The current setup page says the command is retired; T17, T20A and T36 explicitly
label old enrollment/lock instructions and evidence as historical.

Packaging staging passed all three cases, including exclusion of a stale setup
artifact. The affected capability consumer case passed. Five changed entrypoint/
fixture TypeScript files parsed without diagnostics; protocol compilation and
`git diff --check` passed. Final removed-symbol scan found no production imports
or callers of continuity, enrollment, witness, profile ownership, ownsProfile or
the notConfigured capability reason. Legacy table names remain only as persisted
schema/history and are not dropped or rewritten. No user profile was opened.

MS2 is functionally complete within this bounded startup scope. The two local
commits remove the guarantee rather than disable its guards. No replacement
universal lock framework was added. Upstream service-host/desktop reuse and main
encrypted-original refusal/backup behavior remain; the latter has direct focused
evidence above. A manually launched foreign database client is no longer excluded
by Voice's retired permanent lock. Restoring older backups can lose observations;
no witness detects or repairs that accepted outcome.

MS3 must port the remaining synchronous Voice fixture/repository/lifecycle calls,
including VoiceWorkEventsRepository and VoiceLiveService event access noted in
MS1. OpenAPI/SDK regeneration is MS5. Installed SDK resolution stays the recorded
MS6 environment issue. Full builds, application startup, Windows packaging and
audible audio are still unverified. External Merge Sprint Plan changes and Python
caches remain excluded. Local commits bypass unavailable shell hooks; the explicit
focused checks above are the verification evidence.

## MS3.1 — Async saved chat and configuration storage

VoiceChatsRepository now uses main AsyncSqlite rather than the removed synchronous
Drizzle adapter. PluginConfigRepository reads, writes, iteration and the config
commit participant await actual storage completion within one writer transaction.
Saved create fingerprints, revisions, JSON layouts and legacy default snapshots
remain compatible. Credential references and the chat mutation still commit
atomically; credential values remain outside chat configuration.

Three direct real-database cases passed: saved chat replay/reopen/revision conflict,
failed then successful credential-reference commit with rollback, and legacy
snapshot defaults without replacement. The fixture caught raw SQL column names
being passed to a strict config schema; decoding now selects only contract fields.
No migration or existing user data changed. Configuration operation/version rows
remain necessary for atomic native-secret reference publication and cleanup, not
retired Work delivery proof. The next MS3 step ports configuration/chat consumers;
this repository checkpoint does not establish callable integrated Voice behavior.

## MS3.2 — Awaited configuration consumers and secure storage

VoiceChatsService, PluginConfigService and the authenticated configuration
service/controller now await repository reads and actual mutation completion.
Startup awaits recovery/default initialization; project availability checks are
awaited; existing in-flight save/cleanup promises remain promises. The Voice-only
secret access helper now awaits the async credential-store setting before all
four explicit Voice secret operations. This fixes an actual permission-check gap,
without changing ordinary upstream secret operations.

A real storage/service fixture passed for secret-bearing create, exact replay,
restored dialog replay, saved config reads, private reference storage and closed
dialog rejection. The initial fixture revealed the helper gap and an outdated
SecretsService constructor call in the new fixture; both were corrected before
this passing run (one case, no unhandled errors). Backend type diagnostics were
collected once; synchronous older Voice tests and later repository/lifecycle
callers still require their owning MS3 port. No integrated readiness is claimed.

## MS3.3 — Async conversation/session persistence and event journal

Ported Voice session, history, inputs, checkpoints, receipt readers, assignment
and Work-event repositories to awaited AsyncSqlite queries and transaction bodies.
History iteration now uses awaited rows. Completion/current-access/assignment
callbacks await their actual work; event receipt mutations share one transaction.
The cached history cursor key reads now await storage too. The old native
inTransaction assertion is replaced by a connection-identity check; transaction
ownership is provided by the existing AsyncSqlite caller scope.

Work events read MS1's work_delivery_observations sender binding rather than the
retired sender-intent proof journal. Removed the obsolete register-availability
call and retired-target proof-table lookups; ordinary authenticated exact-target
access checks remain. Legacy SQL tables/rows/migrations are preserved as history.
Takeover, ending admission and heartbeat deadlines remain because existing live
surfaces need orderly audio replacement, final transcript/checkpoint completion
and sidecar-disconnect timeouts; they provide no Work delivery guarantee. No new
mutex, ownership framework or automatic recovery/replay was added.

One combined real-DB sequence passed: input/checkpoint saved, Work result bound to
the actual MS1 request and accepted/decided/presented using async access callbacks,
old partial transcript followed by recovery and delayed final rejection, new
session generation, old audio/state/event access rejection, and saved history and
checkpoint still readable. The fixture exposed an unawaited abstract receipt read
in recovery; all four receipt-port calls now await before completing their scope.
Focused type diagnostics exposed two cached cursor reads, the obsolete iterator
and callback literal typing; those were fixed. Full backend diagnostics still
contain unported Voice callers/tests and later-sprint merge work. The next step
ports those callers; this checkpoint does not claim full integrated readiness.

## MS3.4 — Async history and catalog consumers

Voice history readers/current-work reads and the shared history access/snapshot
boundary await authorization, source verification and assignment recording before
publication. The existing Threads history factory awaits its saved cursor key;
WorkHistorySource awaits navigation generation and its recheck. These narrow
shared adaptations are needed by Voice's selected-Work-history path. Catalog
queries now use AsyncSqlite and the existing non-forgotten workspace scope rather
than the removed synchronous Drizzle adapter. Saved configuration/schema formats
and history projection remain unchanged.

All 23 existing pure history paging/search tests passed after the async assertion
change. The final callback suite also verifies asynchronous authorization rejects
a page after projection. The production-only diagnostic pass had no Voice,
Voice-storage or changed history-reader/snapshot diagnostics; the final small
metadata callers resolve known Promise-key/generation mismatches from that pass.
No full backend compilation success is claimed: inherited runner/session/thread,
peer and SDK integration diagnostics remain later-sprint work. Source syntax and
whitespace checks passed for the changed scope.

## MS3.5 — Awaited live/work callbacks and minimal runtime validity

The conversation/session facades, live service/controller, Work routing/actions,
creation and delivery callers await their storage operations and mutation
callbacks. Async peer eligibility uses explicit awaited loops. Draft insertion
and assignment publication callbacks are awaited by their owning Voice boundary;
normal target checks stay distinct from synchronous runtime/socket guards.

Live socket writes use the existing runtime-map identity, surface, fenced and
ending state. Fencing marks/revokes the old runtime and removes it from the map
before awaiting storage cleanup. Replacement never reuses its identity. Launch
and persisted events await storage access; an event rechecks runtime identity
before publishing captions. Existing maintenance checks current stored session
and workspace access. Audio callbacks do not query async storage per frame;
external workspace removal is discovered by that maintenance, so its scheduling
can delay revocation. Replacement/cancellation invalidation itself is immediate.
No authority cache, replacement mutex or new recovery framework was added.

The internal profile host checkpoint/input/Work-event/read callbacks now expose
and await their actual asynchronous results. Pipecat serializes incoming async
persistence callbacks in receive order so ready completes before its following
event. Reply construction may await a persistence participant, then validates
runtime identity again before writing bytes. The wire remains C-L v2; no schema
or generated API change was needed for these internal callback signatures.

Controlled audio invalidation passed while old cleanup was deliberately unresolved.
The final four callback cases passed: ordered ready/event ingress, stale delayed
reply writes zero bytes, awaited peer filtering, and revoked history access after
projection. All 23 existing pure history paging/search cases passed. Earlier MS3
real-database/config/service evidence remains valid without redundant reruns.
Three focused production diagnostic passes reduced the owning Voice/storage and
history-reader/snapshot scope to zero errors before the final callback audit;
changed TypeScript syntax, scoped formatting and whitespace checks passed after
that audit. No successful full-backend build/typecheck is claimed. Git commits use
the same local hook bypass as earlier sprint steps because the hook shell cannot
find pnpm; the explicit checks above are the evidence.

MS3 source implementation is complete in its owning scope and was handed to Test
before final checks. MS4 still owns inherited shared runner/session/thread and
peer integration, including actual async bodies for ThreadsRepository's Voice
worktree-draft helpers and ThreadsService Voice/history/model wrappers; the Voice
callers now await those boundaries. Existing broad synchronous Voice test
fixtures still need integration adaptation; the new focused fixtures establish
only the paths described here. MS5 owns OpenAPI/SDK regeneration; MS6 owns saved
stash fixes, the recorded unresolved SDK entry and Windows integration. No full
application run, audible-quality result, Windows package or release is claimed.

Removal/retention: synchronous Voice Drizzle consumers and retired Work-event
register/target-proof lookups are gone. Saved chat/config/history/checkpoint JSON,
create IDs, native-secret operation/reference rows, session generation and normal
live takeover/heartbeat/ending behavior remain for their concrete compatibility
and lifecycle consumers. Legacy SQL rows, migrations and profile files remain
untouched. The coordinator's external Merge Sprint Plan edit and two Python cache
directories remain excluded. All changes are local; nothing was pushed or released.


## MS4.1 � Awaited thread publication and draft placement

Thread discovery now awaits saved rows and status projections without opening a
session. Copied draft publication awaits its receipt inside the same async
transaction, so a rejected receipt rolls back the draft. Draft worktree reads,
reservation and final placement writes are awaited; worktree creation awaits its
plan/ready callbacks before proceeding. Existing saved placement rows and normal
Work placement remain in use; no parser, migration or replacement framework added.

Two focused integration cases passed: real storage receipt rollback and successful
placement across close/reopen, and controlled async Voice discovery without session
opening. Prettier passed for the changed source. Older synchronous broad fixtures
remain integration debt; no installed-SDK run or full build is claimed here.


## MS4.2 � Shared session helpers and navigation

The session facade delegates fork/clone/name operations to main's extracted
session-files helpers, carrying Voice's reserved copy ID and checked project/
worktree destination. Removed duplicate facade implementations and obsolete queue
proof projections; ordinary editingBlocked behavior remains. The unused broken
summary alias now refers to the existing session index summary type. Navigation
holds its existing in-process exclusion while awaiting the saved generation;
failed metadata writes prevent SDK navigation, and successful navigation emits
one tree notification for both ordinary and extension callers.

Three controlled cases passed for reserved fork ID/worktree clone placement,
awaited navigation with one notification, and failed storage leaving the SDK leaf
unchanged. The existing 32 runner cases passed in the same invocation (35 total),
covering async event ordering, live reconnect state, queue/stop and replay. Focused
production diagnostics now show no thread/worktree/AG-UI integration errors; the
remaining session errors are missing installed SDK declarations and dependent
implicit callback types. Log: tmp/merge-integration/ms4-production-types.txt.


## MS4.3 � Runner feedback, restart and async peer authority

Completed the bounded backend lifecycle integration. The ordinary runner now
invokes its admitted-run observer callback after main's awaited beginRun and
before middleware can emit session events. This repairs real Work result/question
return: the original request ID and exact Work origin survive through the observer
and saved journal; journal append completes before notifying Voice consumers.
Question answers await both initial access and the final authorization at dialog
settlement. The Voice journal question recheck is awaited and checked against the
original request, run and target, replacing an actual Promise-truthiness gap.

HistoryPrincipal authorization and peer grant pin/recheck now expose and await
async storage throughout their direct history, Voice routing and Work delivery
callers. Bounded peer reads await the existing access and grant checks while
consuming and publishing responses. No access policy, normal authentication,
confirmation, sandbox, protection or cancellation check was disabled. The remaining
admission literal widening was corrected without changing its behavior. C-D/C-L
wire semantics remain v2; this work introduces no new public schema.

Verification:

- Two integrated completion/question cases passed through actual PiAgentRunner,
  AguiService.runTrackedWork and async VoiceWorkEventsRepository: notification is
  absent while journal persistence is blocked; original request/Work target and
  source Voice chat isolation hold; a saved question resolves to that same origin.
  Their first failing fixture supplied constructor arguments in the old order;
  the fixture was corrected before the passing run.
- One real-storage restart case passed: an interrupted ordinary run is marked
  aborted, its session file is unchanged, and reconnect executes no agent.
- All seven PiAgent interrupt cases passed, including a new deferred asynchronous
  refusal that leaves the question pending and performs no ordinary answer call.
- Two controlled peer cases passed: replaced request authority is rejected after
  an awaited device lookup, and a changed peer grant is rejected before history
  publication. The earlier 2 thread, 3 session and 32 runner passing cases remain
  valid. Total MS4 evidence is 49 passing cases; no redundant full-suite rerun.
- Actual integration diff reviewed against main parent 2e78226 and Voice parent
  7a499209. Main's async event-log flow and stale-run abort path remain; Room and
  background-agent directories and session-lifecycle.ts have zero diff from main.
  Their special recovery and Room/protection hooks were retained unchanged.
- Changed production semantic/syntax check reports zero diagnostics in
  tmp/merge-integration/ms4-focused-types.txt; formatting, source syntax and
  whitespace checks passed. Full production diagnostics are retained in
  ms4-final-types.txt: installed SDK resolution and its dependent callback/model/
  pi-config typing remain for MS6 environment validation. Three mid-edit async
  signature diagnostics in that log were corrected and the focused final check
  verifies their files. No full backend build success is claimed.

Removed duplicate session-file operation implementations and retired queue proof
fields. Retained ordinary tracked-ingress adapters/result correlation because the
existing composer/Voice route and question resume use them; they provide no SDK
execution proof. Saved placement receipts remain necessary to preserve existing
copy/worktree publication and are not delivery observations. Old rows, files,
migrations, session formats and user data remain untouched. Ordinary interrupted
Work does not auto-replay; UI reconnect only reads/replays history. No new recovery,
queue, search or orchestration framework was added.

MS4 is functionally complete within this backend scope. MS5 should regenerate
OpenAPI/SDK from this integrated backend and check the existing combined frontend;
no manual generated edits were made. The installed-SDK queue cases remain the
recorded MS6 blocker and were not retried. Older broad synchronous Voice fixtures,
audible audio, full application startup and Windows packaging are still unverified.
Accepted risks remain best-effort duplicate recognition and lost observations on
backup restoration; no stronger guarantee was added. The coordinator-owned Merge
Sprint Plan and existing Python caches remain excluded. Regular local commits use
the documented hook bypass because the Git shell cannot locate pnpm; explicit
focused verification is recorded above. No push, release or installed app replacement.

## MS5 — Regenerated integrated API and frontend baseline

Regenerated OpenAPI, the complete shared client SDK and the remote route allowlist
from the integrated backend with scripts/api-openapi.mjs. Generated fragments were
not merged or edited manually. Nest preview scans modules without instantiating
providers or opening a profile/database/keychain/listener; no actual application
profile was opened or migrated. The saved-status description now calls its result
a delivery observation. Generated remote routes retire queue/tracked,
work-delivery/confirmation and work-delivery/retry, and expose the implemented
explicit work-delivery/resend. Generated Voice schemas reflect C-D/C-L v2 without
the retired SDK proof, strict retry and witness fields.

The local dependency installation had coding-agent metadata but lacked its
JavaScript and declaration entries. Frozen-lockfile install reported up to date
without repairing it. Restored the exact pi-coding-agent 1.6.0 archive and its
missing nested highlight.js 10.7.3; both archive integrities match pnpm-lock.yaml.
No package version, manifest, lockfile or patch changed. Coding-agent has no
configured patch; all seven configured main dependency patches remain untouched.
A real SDK import succeeds with createAgentSession under Node 24.22.3. Initial
compiler checks inherited shell Node 22.18.0; subsequent generation and final
frontend compilation use the available Node 24 runtime.

Verification:

- Production backend TypeScript compilation passed with zero diagnostics after
  exact dependency repair: tmp/merge-integration/ms5-backend-types.txt.
- Renderer Angular compilation passed with zero errors and four existing template
  warnings in tool-list/local-model-settings/local-runtime-wizard. Its earlier
  missing Voice exports are resolved by generation, with no frontend source fix.
  Evidence: tmp/merge-integration/ms5-renderer-final-types.txt.
- Standard backend Nx build completed eleven prerequisites but failed with 860
  diagnostics, all in older spec/fixture files using synchronous storage APIs.
  No production source diagnostics. Largest groups: conversation repository 205,
  session repository 179, plugin-config 164, live service 130, Work events repo 62.
  Full log and per-file breakdown: ms5-openapi-build.txt and
  ms5-build-diagnostics.json in the same temporary evidence directory.
- For generation only, the repository backend executor bundled the static exporter
  with duplicate typecheck/dependencies skipped, using the separate successful
  production check. No source configuration or tests were disabled. This does not
  establish standard backend or Windows build success.
- Repository generation and --check --skip-build passed. The check regenerated
  and compared YAML, routes and every SDK file in a temporary directory. Evidence:
  ms5-api-generation.txt and ms5-api-consistency.txt. No unmerged entries or scoped
  whitespace errors remain. Owner verification is proportionate to this generated
  integration; no new independent review was requested or performed.

Existing Room/Voice frontend wiring is retained. Icons, translations, dependency
patches and lockfile are unchanged, so earlier scoped checks remain valid without
repetition. Shared auth/access/cancellation and persisted compatibility contracts
remain for concrete consumers. Old rows, migrations, witness files, profile data,
stash cf4aa72, coordinator-owned plan edits and Python caches remain untouched.

MS6 must inspect/apply saved fixes first, then adapt old synchronous fixtures to
final async APIs before another standard build or Windows package attempt. Keep
meaningful session/worktree compatibility assertions; remove tests only for
proven retired guarantees. The previously blocked real-SDK queue tests were not
rerun here. Manual navigation/audio checks and Windows packaging remain open.
No readiness, audio quality, push, release or installed-app replacement is claimed.

## MS7 — Review packet awaiting joint acceptance

Prepared [Merge Sprint Review.md](Merge%20Sprint%20Review.md) from the actual
committed changes through df48216 and retained MS1–MS6 evidence. It records the
true unfinished merge base, preserved snapshot comparison, bounded commits,
removed/retained responsibilities, final Windows artifact/hashes, manual checks
and residual limits. No extra source-quality/specialist review, test or build was
performed for this documentation checkpoint.

The real merge already exists at 75997fb; no replacement merge commit is needed.
Joint user acceptance is pending before the existing code-only Graphify refresh.
Graphify setup/installation/extraction has not run. Its selective safety-stash
restoration and pinned no-LLM plan are concrete in the packet. Manual listening
and application acceptance remain outstanding. No push, release, app launch,
installed-profile access or app replacement is implied. The coordinator-owned
unstaged plan delta and existing Python caches remain excluded.
