> Current execution order, approved 26 November 2026: create an unfinished,
> non-runnable true merge basis first; then perform MS1–MS6 cleanup as small real
> branch commits. This supersedes the original plan's implementation and MS7 merge
> gates below. Preserve the paused MS1 recovery snapshot; do not replay it wholesale.

# Merge Sprint — Voice Integration Simplification

Status: **Merged and built for Windows. Manual acceptance remains open.**

The Windows build opened the existing profile after a local database conversion
and restoration of the saved Voice chats. A live conversation worked. In the
OpenAI Realtime interruption test, the response continued after the first spoken
stop. A provider cancellation arrived later, and the Voice session ended with a
transport failure. The timing and failure are still under investigation.
Revision 1 — 26 November 2026.

## Goal

Finish the existing main/Voice merge using pragmatic upstream behavior and the
accepted delivery simplifications, without implementing the broader Thread Search
Extension Plan. The user has approved implementation. Commit `75997fb` records the
intentionally non-runnable merge basis. Functional changes follow in separate commits.

## Baseline and preserved work

- Pending main merge input: `2e78226`; Voice branch: `feature/voice-chat`.
- 22 of 34 original conflict files resolved; 12 remain unmerged.
- Original local Voice fixes are preserved in stash `cf4aa72`, not yet reapplied.
- The experimental async port is saved in `tmp/merge-integration/async-port-draft.zip`
  and `.patch`; it was removed from the active working tree and is not validated.
- Existing evidence: five SDK-loading tests, icon/i18n/format checks and syntax checks
  passed in their recorded scope. They do not establish full integration success.

## Accepted simplifications and retained behavior

- Stable request IDs reach the Work agent; duplicate handling is best effort by
  the agent. Possible duplicate processing is accepted; do not promise exactly-once.
- Retire strict per-attempt SDK proof/fences and external backup-rollback witness
  requirements rather than porting them into another elaborate architecture.
- Remove the Voice-only permanent main-database EXCLUSIVE lock; reuse upstream
  startup and async writer/readers. Review the extra Voice profile mutex separately.
- Keep normal authentication, peer/thread access, sandbox rules, thread run exclusion,
  cancellation and minimal invalidation of stale Voice audio/history events.
- Follow main restart behavior for normal Work runs: interrupted runs are aborted,
  saved history remains and the user decides how to continue. Preserve upstream
  special background-agent and Room recovery behavior.
- Existing encrypted originals follow main's non-destructive refusal/recovery behavior.
  Do not delete old witness/database files as incidental cleanup.

## Execution policy and approval gate

One integration lead owns shared contracts and the combined result. Execute in the
order below. Do not run overlapping writers or independently invent consumer
contracts. For each task: brief relevant code walkthrough, implement the bounded
outcome, run focused checks, then discuss the actual diff and residual risks.
Optional robustness work is documented for joint decision, not added automatically.
Reconsider an approach if it becomes expensive; ask the user about materially
uncertain alternatives. These working agreements apply to Voice integration work,
not unrelated Pi-Kit development.

All YouTrack items start in **Backlog**. The sprint has no committed start/end date
until the user approves/schedules it. Implementation waits for explicit approval of
this sprint revision. Later tasks with their own acceptance condition do not imply
an automatic push, release or running-app replacement.

## Ordered tasks

| Order | Task | Depends on |
| --- | --- | --- |
| MS0 | Freeze the simplified Voice delivery contract and merge baseline | User approval |
| MS1 | Simplify Voice handoff and retire strict SDK delivery fences | MS0 |
| MS2 | Remove witness enrollment and Voice-exclusive database startup gates | MS1 |
| MS3 | Port Voice persistence and retain minimal session validity on async storage | MS2 |
| MS4 | Finish runner, session and thread merge conflicts using upstream lifecycle | MS1, MS3 |
| MS5 | Verify combined frontend and regenerate API contracts | MS4 |
| MS6 | Reapply saved Voice fixes and validate a Windows integration build | MS5 |
| MS7 | Review the merged outcome, finalize the merge and refresh Graphify | MS6 |

## MS0 — Freeze the simplified Voice delivery contract and merge baseline

## Goal
Turn the accepted simplifications into one small producer/consumer contract before changing runtime code.

## Dependencies
User approval of Merge Sprint revision 1

## Read entry points
libs/shared/protocol/src/work-delivery.ts; libs/shared/protocol/src/work-delivery-contract.ts; apps/backend/src/voice/voice-work-actions.service.ts; apps/backend/src/agui/work-delivery.service.ts; doc/voice/architecture/Merge Integration Status.md

## Write scope
Shared Voice/work-delivery protocol contracts, plugin function/message descriptions and a short compatibility note; inspect current saved data without altering it.

## Work
Pin main merge input and the pre-merge Voice stash. Map old strict-delivery fields/states to supported simplified states. Define a stable opaque request ID carried to the Work agent, the repeated-ID instruction, request/result correlation, unknown outcomes and upstream restart semantics. Identify existing clients that require a capability/version change; do not silently reinterpret an old strong contract.

## Acceptance
One documented contract/change map covers ID propagation, status and recovery; old at-most-once/witness claims are explicitly retired; ordinary access, cancellation and sandbox rules remain; no unresolved architecture alternative is hidden in implementation.

## Verification
Contract examples and a joint walkthrough; no stochastic LLM duplicate-suppression guarantee.

## Exclusions
No new request scheduling framework, no strict proof cache, no feature implementation before user approval.

## Working agreement
Voice-only integration work, including necessary shared entry points. Preserve incoming main behavior. English artifacts; KISS and clear responsibilities; document optional residual risks for joint review. No new search/orchestration/UI features.

**Approval gate:** planned only; do not begin implementation before user approval of the sprint.

## MS1 — Simplify Voice handoff and retire strict SDK delivery fences

## Goal
Deliver existing Voice requests through the ordinary Work path with stable identity and best-effort model duplicate handling.

## Dependencies
MS0

## Read entry points
apps/backend/src/agui/work-delivery.service.ts; apps/backend/src/agui/runner-work-delivery.runtime.ts; apps/backend/src/pi/work-sdk-session.ts; apps/backend/src/pi/work-sdk-queue.ts; apps/backend/src/voice/voice-work-delivery.ts; plugins/pipecat

## Write scope
Existing handoff service/runtime, SDK wrappers and Pipecat work-action adapter; shared protocol changes follow MS0.

## Work
Remove the dependency on per-attempt durable proof before every SDK effect. Prefer the existing ordinary Work dispatch/queue path, retaining basic thread run exclusion and task/result correlation. Carry the request ID consistently to the agent and keep original user text distinct from host metadata. Supply the repeated-ID behavioral instruction without requiring model recognition to be deterministic. Remove obsolete capability gates and claims as their callers are replaced, not by bypassing guard failures.

## Acceptance
An existing Voice request reaches the chosen Work thread with its stable request ID; a replay keeps that ID; a genuinely new request gets another ID; returned events keep their destination; normal execution/steer/follow-up behavior stays as in the existing feature; no strict SDK-fence dependency remains in the simplified path.

## Verification
Controlled adapter/runtime tests for payload identity, routing and status; code review verifies ordinary sandbox/access/cancellation paths remain. No exactly-once test assertion.

## Exclusions
No new multi-thread coordination or autonomous parallel-dispatch feature from the broader plan.

## Working agreement
Voice-only integration work, including necessary shared entry points. Preserve incoming main behavior. English artifacts; KISS and clear responsibilities; document optional residual risks for joint review. No new search/orchestration/UI features.

**Approval gate:** planned only; do not begin implementation before user approval of the sprint.

## MS2 — Remove witness enrollment and Voice-exclusive database startup gates

## Goal
Start Voice using main database ownership/startup behavior without the extra strict-delivery infrastructure.

## Dependencies
MS1

## Read entry points
apps/backend/src/db/work-delivery-continuity.service.ts; apps/backend/src/db/work-delivery-witness.ts; apps/backend/src/db/work-delivery-enrollment.ts; apps/backend/src/db/profile-ownership.ts; apps/backend/src/db/database.service.ts; apps/backend/src/db/db.module.ts; apps/backend/src/agui/work-delivery-host.ts

## Write scope
Voice-specific continuity/enrollment services and their startup/DI/command/capability references; preserve old user files and rows.

## Work
Retire external rollback-witness requirements and enrollment/startup gates. Remove Voice-only permanent EXCLUSIVE main-DB locking. Reuse main desktop/service-host startup and async writer/readers; remove the extra profile mutex if its only remaining purpose was the retired guarantee. Keep upstream controls unchanged. Do not resurrect removed encrypted startup: preserve main refusal/backup behavior for encrypted originals. Preserve legacy witness/data files without requiring them at startup.

## Acceptance
No witness/enrollment or Voice-exclusive main-DB lock is needed for Voice readiness; upstream reader/writer configuration remains usable; normal existing host reuse is preserved; obsolete files/data are not deleted; encrypted originals retain upstream behavior.

## Verification
Focused startup/DI/storage checks with ordinary and legacy-profile fixtures; changes to upstream files are minimal and explained.

## Exclusions
No universal exclusion guarantee against manually launched foreign DB clients; no automatic data reset or bulk legacy cleanup.

## Working agreement
Voice-only integration work, including necessary shared entry points. Preserve incoming main behavior. English artifacts; KISS and clear responsibilities; document optional residual risks for joint review. No new search/orchestration/UI features.

**Approval gate:** planned only; do not begin implementation before user approval of the sprint.

## MS3 — Port Voice persistence and retain minimal session validity on async storage

## Goal
Make existing Voice history/config/session storage work with main AsyncSqlite without recreating the retired reliability layer.

## Dependencies
MS2

## Read entry points
apps/backend/src/db/voice-*.ts; apps/backend/src/db/plugin-config.repository.ts; apps/backend/src/db/history-metadata.repository.ts; apps/backend/src/voice/voice-catalog.service.ts; apps/backend/src/voice/voice-session.service.ts; apps/backend/src/voice/audio-session.service.ts

## Write scope
Voice-specific repositories and direct DB consumers; shared repositories only where necessary for existing Voice integration.

## Work
Use main asynchronous queries and transactions, replace obsolete synchronous Drizzle usage, await callbacks/iterations at actual mutation boundaries and reuse main serialization. Keep simple saved-chat/live-session identity plus cancellation/invalidation so old audio/transcript events cannot contaminate a replacement session. Review takeover/lease/per-write machinery by remaining necessity. Keep persisted profile/history compatibility and existing secret storage behavior. Reuse useful draft portions only after review.

## Acceptance
Existing chats/profiles/history load and save with AsyncSqlite; new sessions start; stale connection events are rejected or ignored appropriately; no unawaited mutations or synchronous Promise-as-boolean checks; data remains readable across the intended migration.

## Verification
Focused repository/lifecycle tests, one old/new session event sequence and existing data fixtures; targeted type checks after consumers are wired.

## Exclusions
No new global authorization framework, no new physical history consolidation and no new search tables.

## Working agreement
Voice-only integration work, including necessary shared entry points. Preserve incoming main behavior. English artifacts; KISS and clear responsibilities; document optional residual risks for joint review. No new search/orchestration/UI features.

**Approval gate:** planned only; do not begin implementation before user approval of the sprint.

## MS4 — Finish runner, session and thread merge conflicts using upstream lifecycle

## Goal
Complete existing Work/Voice backend wiring while preserving main Rooms, background agents and async event logging.

## Dependencies
MS1, MS3

## Read entry points
apps/backend/src/agui/pi-agent-runner.ts; apps/backend/src/pi/pi-session.service.ts; apps/backend/src/pi/session-files.ts; apps/backend/src/threads/threads.service.ts; apps/backend/src/db/threads.repository.ts; apps/backend/src/worktree/worktree.service.ts

## Write scope
Runner/session/thread/worktree/history integration conflicts and directly affected callers; no unrelated main refactors.

## Work
Combine existing Voice handoff/history/copy behavior with main async event log, extracted session-file helpers, protection and Room hooks. For interrupted ordinary Work runs, use main abort-on-restart behavior; Voice does not auto-replay them. Preserve main special background-agent/Room recovery. Keep frontend reconnect distinct from backend restart. Reconcile shared history source/caller signatures without duplicating parsers.

## Acceptance
No backend conflict markers; existing Voice-to-Work delivery and result/question return are wired; ordinary interrupted work stays stopped until instructed; normal main Work/Room/background behavior is retained; old history and copy/worktree behavior remain compatible.

## Verification
Targeted runner, session, thread and restart tests; review the actual integrations against both merge parents.

## Exclusions
No new Current-Work-Thread replacement, assignment ownership model or distributed history-search implementation.

## Working agreement
Voice-only integration work, including necessary shared entry points. Preserve incoming main behavior. English artifacts; KISS and clear responsibilities; document optional residual risks for joint review. No new search/orchestration/UI features.

**Approval gate:** planned only; do not begin implementation before user approval of the sprint.

## MS5 — Verify combined frontend and regenerate API contracts

## Goal
Complete the combined UI/API baseline using the existing frontend resolutions and the final backend contract.

## Dependencies
MS4

## Read entry points
doc/api/openapi.yaml; libs/shared/api/src/generated; apps/renderer/src/app; libs/settings; libs/threads/feature-sidebar; libs/shared/i18n; pnpm-lock.yaml

## Write scope
Generated OpenAPI/SDK, existing frontend conflict-resolution adjustments and lockfile consistency.

## Work
Regenerate OpenAPI and client code from the integrated backend using repository scripts; do not merge generated fragments manually. Reuse the already resolved Room/Voice frontend wiring and fix only incompatibilities exposed by the final contract. Confirm icon/i18n consistency and dependency patches; avoid repeating unchanged checks unnecessarily.

## Acceptance
All merge conflicts resolved; backend/renderer type checks and applicable contract generation checks pass; Room/Voice navigation remains coherent; generated files match their source.

## Verification
Focused compilation plus generated API consistency; repeat icon/i18n checks only if those files change or tool compatibility requires it.

## Exclusions
No sidebar redesign, event-queue tab or module-settings redesign from future feature planning.

## Working agreement
Voice-only integration work, including necessary shared entry points. Preserve incoming main behavior. English artifacts; KISS and clear responsibilities; document optional residual risks for joint review. No new search/orchestration/UI features.

**Approval gate:** planned only; do not begin implementation before user approval of the sprint.

## MS6 — Reapply saved Voice fixes and validate a Windows integration build

## Goal
Restore preserved local Voice fixes on the merged baseline and produce a reviewable Windows test build.

## Dependencies
MS5

## Read entry points
Safety stash cf4aa72 (inspect/apply without dropping); apps/backend/project.json; apps/renderer; plugins/pipecat; doc/voice/architecture/Merge Integration Status.md

## Write scope
Exact pre-merge stash delta and directly affected integration/build files.

## Work
Inspect the saved Voice delta and apply it without deleting the safety reference. Resolve conflicts using the reviewed simplified contract and preserve working audio fixes. Run checks proportional to actual changes and build into a separate test-output directory to avoid overwriting a running installation. Record exact build revision and automated outcomes. Prepare a short manual checklist for session resume, delegation/results, interruption and main UI coexistence. If restored fixes change backend/protocol API sources, regenerate the affected MS5 artifacts and repeat their consistency checks before the Windows build.

## Acceptance
Saved local work is accounted for; applicable automated checks and Windows package succeed, or a concrete failure is reported without claiming readiness; no installed app is replaced implicitly; manual listening checks are clearly separated from simulated tests.

## Verification
Affected automated tests/build plus a concise manual checklist; no claim to have verified audible quality automatically.

## Exclusions
No automatic publishing/push or restart of the user's running instance without an applicable request; no unrelated audio tuning.

## Working agreement
Voice-only integration work, including necessary shared entry points. Preserve incoming main behavior. English artifacts; KISS and clear responsibilities; document optional residual risks for joint review. No new search/orchestration/UI features.

**Approval gate:** planned only; do not begin implementation before user approval of the sprint.

## MS7 — Review the merged outcome, finalize the merge and refresh Graphify

## Goal
Make the accepted integration and remaining risks understandable, then update the architecture index for the actual final source tree.

## Dependencies
MS6

## Read entry points
doc/voice/architecture; existing Graphify setup under the repository; pending merge metadata and final test evidence

## Write scope
Final integration diff, merge notes, approved commit and existing local Graphify outputs/setup.

## Work
Walk through the actual diff and risk list with the user. Ask about materially unresolved choices rather than adding speculative safeguards. After acceptance and required checks, finalize the existing merge commit with focused English text and preserve stash recovery references until accounted for. Refresh Graphify using the existing local setup on the integrated Work/Voice tree, recording revision/scope/exclusions. Report outstanding manual acceptance separately.

## Acceptance
User review/acceptance is recorded; no unresolved merge entries; merge commit and verification references are recorded if approved; updated architecture graph matches the recorded source; all accepted simplifications and residual risks are documented.

## Verification
Joint diff/risk walkthrough, final integration status and graph scope/revision record.

## Exclusions
No automatic push, release, new graph technology or implementation of later search/orchestration features.

## Working agreement
Voice-only integration work, including necessary shared entry points. Preserve incoming main behavior. English artifacts; KISS and clear responsibilities; document optional residual risks for joint review. No new search/orchestration/UI features.

**Approval gate:** planned only; do not begin implementation before user approval of the sprint.

## Scope exclusions and residual risks

No new distributed chat index, autonomous thread assignment/ownership UI, incoming
feedback queue UI or settings redesign is part of this sprint. Their broader plan
remains separate. Duplicate processing and loss of historical delivery knowledge
after restoring an old backup are accepted residual risks. Model compliance is not
a deterministic testable exactly-once guarantee. Status must remain honest when a
handoff outcome is unknown. Manual audio quality requires the user's listening test.

## Plan verification

Owner check: task order settles the shared contract first, removes obsolete startup
requirements before the async persistence port, integrates runtime behavior before
client generation, and reapplies local fixes before final build/acceptance. Graphify
is refreshed last, against the accepted combined baseline. A focused independent task-split review using GPT-6.1 Sol with medium reasoning
found no consequential issues. Its handoff clarification is incorporated in MS6:
API changes from restored fixes trigger affected generation checks. YouTrack
read-back confirmed all nine sprint items, Backlog states, parent links and the
planned dependency links. No additional Astra
review or stronger model is authorized or required for this preparation.

## YouTrack publication

Target: project **pi-kit**, existing **pi-kit Kanban Board**, dedicated sprint
**Merge Sprint — Voice Integration**. Keep the existing columns. Enable the board's
sprint selector and explicit sprint membership so these tasks form a real group.
An overview issue contains this plan and the tasks link to it as subtasks; dependency
links follow the table. Publication results and direct links are added after API
read-back verifies sprint membership and Backlog states.

## Published review links

The dedicated Pi-Kit instance is the active tracker for this sprint.

- [Merge Sprint on the Agile board](https://pi-kit.youtrack.cloud/agiles/218-1/233-2)
- [Sprint overview](https://pi-kit.youtrack.cloud/issue/PK-1)

| Order | YouTrack task | Depends on |
| --- | --- | --- |
| MS0 | [Freeze the simplified Voice delivery contract and merge baseline](https://pi-kit.youtrack.cloud/issue/PK-2) | User approval |
| MS1 | [Simplify Voice handoff and retire strict SDK delivery fences](https://pi-kit.youtrack.cloud/issue/PK-3) | PK-2 |
| MS2 | [Remove witness enrollment and Voice-exclusive database startup gates](https://pi-kit.youtrack.cloud/issue/PK-4) | PK-3 |
| MS3 | [Port Voice persistence and retain minimal session validity on async storage](https://pi-kit.youtrack.cloud/issue/PK-5) | PK-4 |
| MS4 | [Finish runner, session and thread merge conflicts using upstream lifecycle](https://pi-kit.youtrack.cloud/issue/PK-6) | PK-3, PK-5 |
| MS5 | [Verify combined frontend and regenerate API contracts](https://pi-kit.youtrack.cloud/issue/PK-7) | PK-6 |
| MS6 | [Reapply saved Voice fixes and validate a Windows integration build](https://pi-kit.youtrack.cloud/issue/PK-8) | PK-7 |
| MS7 | [Review the merged outcome and refresh Graphify](https://pi-kit.youtrack.cloud/issue/PK-9) | PK-8 |

The overview and eight tasks belong to the dedicated sprint on the Pi-Kit Kanban
board. The sprint was recreated from this local plan. Use only the dedicated
Pi-Kit instance to track the remaining work.
