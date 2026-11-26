# Thread Search Extension Plan

Status: working architecture and implementation proposal, updated 25 November 2026.
Product decisions below have been discussed with the user. Implementation details
still require a joint architecture/code walkthrough before feature implementation.

This repository document consolidates the current decisions from the external
Voice planning drafts. Continue maintaining this document as the shared plan;
superseded drafts must not reintroduce different search or routing defaults.
The diagrams in this directory illustrate the architecture; they do not prove
that a proposed feature is already implemented.

## Joint review checkpoint — 25 November 2026

Scope update confirmed on 26 November: the pragmatic engineering, KISS/SoC and
feature-first joint risk-review agreements apply only to the Voice extension and
its necessary integration work. Their canonical instructions are now
`doc/voice/AGENTS.md`; root `AGENTS.md` routes Voice tasks there without making
these agreements general Pi-Kit policy. Earlier references below to recording
the agreements in `AGENTS.md` refer to this scoped arrangement. The previously
agreed English project-language rule remains repository-wide.

### General engineering preference — confirmed 26 November 2026

Use pragmatic, proportionate solutions. Before adding protection/recovery machinery,
evaluate realistic likelihood, concrete consequences and ongoing code complexity.
For very rare or low-impact cases, prefer a simple implementation with a documented
accepted residual risk over elaborate defensive protocols. Distinguish estimates
from measured frequency and do not promise guarantees the simpler design cannot
provide. Reuse upstream behavior and keep meaningful access checks. This preference
is also recorded in the repository's `AGENTS.md` for future implementation work.

Further confirmed workflow: balance KISS and separation of concerns, keeping
responsibilities clear without unnecessary layers. Focus implementation on the
agreed feature's primary functionality. Record newly discovered edge cases and
potential runtime/reliability issues during the task; do not automatically add
complex safeguards for every risk. At the joint feature/diff walkthrough, present
the implemented behavior, relevant checks and residual risks, then decide together
which additional defenses merit implementation. Do not repeatedly interrupt work
for hypothetical risks, conceal a broken core path, or equate optional robustness
work with the feature's functional acceptance. The same workflow is recorded in
`AGENTS.md` so it applies beyond this Voice plan.

Complexity checkpoint: if the implementation becomes elaborate or costly, revisit
the approach and seek a simpler solution before proceeding. Bring materially
different unresolved alternatives to the user with a focused question, their
practical tradeoff and a recommendation; ordinary implementation choices remain
autonomous. Prior implementation effort is not a reason to retain unnecessary
complexity. This refinement is also recorded in `AGENTS.md`.

### Delivery simplification decision — 26 November 2026

The user accepts best-effort handling of repeated delegated messages instead of
the existing strong at-most-once execution machinery. Include a stable request
identifier in the information delivered to the Work agent. For a repeated delivery
of the same request, retain that identifier and instruct the Work agent to recognize
it and avoid processing the request again. A genuinely new user request receives
a new identifier, even if its wording happens to match an earlier request.

Repeated messages may reach the agent. Duplicate suppression by the model is a
behavioral expectation, not a deterministic guarantee, particularly after context
compaction or across separate execution contexts. The user accepts the possibility
of occasional duplicate processing. The frequency has not been measured; do not
claim that duplicates are impossible or that exactly-once execution is guaranteed.

This decision supersedes requirements below for strong delivery exclusion,
proof-before-every-SDK-effect fences and exactly-once delivery acceptance. Do not
introduce a new scoped-authority cache or SDK redesign solely to preserve those
superseded guarantees. Revise the existing delivery contract, status semantics,
recovery rules and tests consistently before removing the machinery; retaining
accurate request/result correlation is still required.

Ordinary authentication, thread-use authorization, existing confirmations and
normal cancellation remain in scope. Acceptance of duplicate processing is not
permission to remove these unrelated controls. The implementation review must
distinguish them from delivery-specific fences rather than deleting all guards.
No source-code removal is performed by this decision record alone.

#### Remove the separate backup-rollback witness

Also confirmed on 26 November: remove the separate delivery continuity witness
whose purpose is to detect an older delivery database restored after a later
execution. The user accepts that backup restoration may lose knowledge of previous
deliveries. Retaining this external witness and its enrollment/recovery machinery
is not a requirement of the simplified design. Its real-world frequency has not
been measured; rarity is the user's product-risk assessment.

After restart or restoration, do not automatically re-execute work with an uncertain
outcome. Show an unknown/interrupted state and allow the user to decide how to
continue. Without an external witness, the system cannot reliably detect every
restored backup or prove an old pending entry was never executed; recovery rules
must acknowledge this limitation rather than claiming rollback detection. Explicitly
handle ambiguous pre-start/queued records too when their safety cannot be established.
Normal thread messages/history and the chosen request correlation remain intact.

Remove witness-specific startup gates, enrollment requirements and protocol/test
claims consistently, without deleting original user data or silently migrating
existing files destructively. Authentication, thread access, ordinary cancellation
and single-backend data-directory ownership are separate controls and remain.

#### Reuse main's restart behavior

#### Planned compatibility cleanup: reuse main's safeguards

Confirmed on 26 November: add a bounded compatibility-cleanup task before completing
the merge. Reuse main's safeguards instead of preserving stricter Voice delivery
machinery by default. This is planning authorization; it is not evidence of completed
code changes or successful integration tests.

Scope and sequence:

1. Map Voice guard callers to the guarantee they implement. Preserve authentication,
   peer grants, existing sandbox protection, normal per-thread run exclusion and
   ordinary cancellation. Do not remove unrelated checks based on naming alone.
2. Remove the requirement for a permanently exclusive main database connection in
   Voice startup/delivery capability. Reuse desktop/service-host startup behavior
   and main's async writer/readers. Review the separate Voice profile mutex: retain
   it only if a demonstrated remaining Voice invariant needs it, otherwise remove
   its additional startup gate. Document that normal host discovery is not a universal
   exclusion guarantee against arbitrary manually opened processes or DB clients.
   Earlier statements in this plan that require Voice-specific profile exclusion
   are superseded to this extent; shared upstream ownership controls stay intact.
3. Replace/remove strict per-attempt SDK fences and backup-witness/enrollment gates
   consistently with the accepted best-effort delivery decision. Include the stable
   request identifier and model-facing repeated-request handling; keep accurate
   task/result correlation and honest delivery status without promising at-most-once
   execution. Do not implement a new authority-cache architecture to preserve a
   guarantee the user explicitly dropped.
4. Reuse main's established async-admission / synchronous-prepared-state pattern
   where an immediate SDK check is still required. Main's `ThreadProtectionService`
   already implements this for its own domain; do not mix sandbox authorization
   with Voice session ownership or add unrelated responsibilities to that service.
5. Keep minimal Voice connection/session identity and invalidation so delayed old
   audio/transcript events cannot write into a replacement session. Review durable
   takeover, lease and per-write rules individually against this remaining need;
   avoid introducing a second general authorization system.
6. Port the remaining Voice storage and callers to main's async contracts. Reuse
   normal Work restart/abort semantics, update affected protocol/status contracts,
   regenerate artifacts, and retire tests asserting removed stronger guarantees.

Verification: normal host reuse/double-start behavior remains as upstream; main's
reader/writer configuration works without a Voice-exclusive DB lock; old connection
events do not contaminate the replacement session; access and sandbox checks still
apply; ordinary abort and per-thread execution rules remain; repeated request IDs
reach the agent consistently; uncertain interrupted work is not auto-replayed.
Model compliance with the duplicate-handling instruction is best effort, not an
exactly-once assertion. Add focused migration/startup coverage and preserve all
existing user data, including obsolete witness files, unless cleanup is separately
specified. Do not restore the whole experimental async-port draft unchecked.

This task supersedes the earlier requirement to preserve strong Voice delivery
exclusion/witness semantics during I0. It does not implement the new multi-thread
orchestration/search features, which still await their own joint plan review.

Graphify follow-up confirmed: after integrating and verifying the merged baseline
and reconciling the saved local Voice changes, refresh the existing architecture
graph for that actual combined Work/Voice source tree. Record the indexed revision,
source scope and exclusions so the older main-only graph is not mistaken for it.
Use the graph selectively to locate modules and dependencies; verify runtime,
authorization and persistence behavior against current code and focused tests.
Reuse the existing local Graphify setup rather than adding a second index or new
model-cost workflow. Graph refresh is not evidence that new search features exist.

#### Existing restart behavior to preserve

Confirmed on 26 November after inspecting main: Voice-delegated normal Work runs
reuse main's lifecycle rather than introducing automatic replay. `PiAgentRunner`
marks runs left running by a previous backend process as aborted during startup.
Retain their saved history; Voice can report the last known state and the user
decides whether and where to continue. A continuation is new work based on the
saved/current state, not a guarantee of resuming the exact interrupted model call.
Do not independently auto-dispatch an interrupted normal run from a Voice outbox.

Closing only the UI while the backend remains alive does not stop its work. A
restart of the backend and a frontend reconnection must not be treated alike.

Preserve main's separate existing behavior for background agents and Rooms:
eligible background agents recover through their durable runtime while sandboxed,
cleanup-held or crash-loop cases stay blocked; interrupted Room worker tasks fail
and require approval to run again, whereas Room coordination can process pending
wakes. This decision does not impose the normal Work restart policy globally.

Code references checked in main: `agui/pi-agent-runner.ts` startup recovery,
`bg-agents/bg-agents.service.ts` recovery, and `rooms/room-worker.service.ts` /
`rooms/room-lead.service.ts`. User-facing status must distinguish completion,
interruption and unknown outcome rather than infer success from a stored message.

Today's discussion is saved in this document. Planning is paused for the day;
the complete implementation plan has not yet received final joint approval.
No feature implementation is authorized by this checkpoint alone.

Confirmed functional decisions:

- Voice coordinates multiple topic-specific Work threads. No dedicated management
  Work thread or mandatory single Active/Current Work Thread is required.
- Work created for a specific saved Voice thread belongs under that Voice thread
  in navigation. Explicit permission to use an existing thread does not move it.
  Creation/grouping, delegated use and read/search access remain distinct.
- Voice can create suitable new threads and run clearly independent work in
  parallel when intent, authorization and placement are clear. Reuse appropriate
  assigned threads; being busy alone does not justify duplicate work.
- Distinguish steering, queued follow-up and independent execution; clarify real
  ambiguity. Keep each task and all its results/questions tied to its destination.
- Keep completed tasks and their threads/history available. Archive or delete
  only on explicit user instruction under existing checks.
- Direct user inputs in assigned Work threads reach Voice as contextual events,
  normally silently, without sending the input as another execution request.
- One durable incoming-event inbox per Voice thread supports silent updates,
  attributed informational messages and one actionable discussion at a time.
- The user can pause/resume questions in natural conversational language. A
  dedicated sidebar tab exposes pending questions and actual blocking state.
  A suitable pause can prompt one non-intrusive invitation to handle the backlog;
  it does not automatically resume discussion or repeatedly nag the user.
- Search can recover earlier Voice conversations and their related Work threads;
  returning to another Voice conversation requires the user's choice.
- Project documentation and diagrams are English. Detailed UI design follows
  functional review. Existing diagram layout is preserved unless jointly changed.

Next joint review:

1. Walk through distributed content search, scope, coverage and source access.
2. Review backend/plugin contracts, persistent relationships, migration and
   compatibility against the integrated code baseline.
3. Design the UI after settling functionality, then refine bounded tasks/tests.
4. Perform a full consistency pass: today's multi-thread assignment model
   supersedes earlier single-current-target assumptions, including outside drafts,
   diagram labels and legacy implementation behavior. Those artifacts have not
   all been reconciled by this planning update.

The current feature branch merge remains an integration prerequisite. This
checkpoint makes no claim of a completed merge, new runnable build or implemented
index/coordination system. Resume from this review list rather than repeating
today's already confirmed decisions.

## 1. Purpose and agreed behavior

Voice primarily mediates between the user and Work threads. It can answer from
its available conversation context, browse threads, coordinate assigned Work threads, and
delegate through the existing plugin functions. Research, inspection and execution
requiring tools belong in a Work thread. We are not adding all Work tools to Voice
or generalizing Voice's administration interface for every thread type.

- Understand the user's intent from the conversation and preserve the complete
  request across follow-up clarification and short confirmations.
- Act when the request and destination are clear, within existing access and
  sensitive-action confirmation rules.
- Ask a focused question when intent, destination or placement is unclear.
- Reuse suitable assigned Work threads, keeping unrelated topics in separate
  contexts. Voice may create a new topic-specific Work thread when intent and
  supported placement are clear; it reports the creation without a routine approval
  loop. Clarify missing placement or ambiguous intent before acting.
- Search can discover other accessible threads, but discovery is not permission
  to send work to them. Ask the user to assign an existing unassigned thread before
  using it for execution. A read-only reference can inform a new assigned task.
- Offer only room, project and execution-host combinations actually supported by
  the integrated application. A room relationship is not an execution host.

A Voice thread coordinates a persistent set of assigned Work threads. There is no
required single Active/Current Work Thread in the target design. Resolve follow-ups
against the referenced topic and task; ask when several assignments fit. A
dedicated management Work thread or special coordinator mode is not part of this
design. Existing single-target behavior is implementation baseline, not the target
product rule; migration is required before replacing it.

## 2. Search conversation contents

Search must find topics discussed in messages even when titles and summaries do
not mention them. Both Work and Voice histories are included. A search-only Voice
thread is not offered as an executable Work target.

Each instance maintains a persistent, rebuildable content index for histories it
owns. The existing history stores remain authoritative:

- Work: agent session files, including retained branches and compaction records.
- Voice: its existing database-backed history.
- Shared access: reuse the existing common history representation and source
  adapters instead of adding another history abstraction or parser.

The index contains bounded passages with source instance, thread, entry references,
branch, time and source revision. Retained older messages and accessible archived
threads remain discoverable; results identify old branches and archived state.
The selected conversation chain used by the current UI is not the entire archive.
The History domain must expose an appropriate bounded traversal if its existing
selected-chain reader cannot provide the required coverage.

System instructions, secrets, binary attachments and arbitrary large tool outputs
are not indiscriminately indexed. Attachment/OCR and comprehensive tool-output
search are separate scope. Report coverage accurately.

Use the existing SQLite infrastructure rather than adding a graph database.
Verify text-search support in the packaged driver. Evaluate normalized full-text
search and bounded query variants against representative paraphrased topics;
semantic passage retrieval is a separately budgeted extension if those methods
do not meet acceptance. A specific search engine is not yet selected.

## 3. Distributed search

An open recall question searches all connected, authorized source instances in
parallel, with bounded concurrency, deadlines and result sizes. A local match
does not end the search. An explicit room, project, host, time or thread-type
restriction applies consistently across sources and is not silently widened.
Room/project proximity can improve ranking without excluding other allowed
sources from an unrestricted query. Clear follow-up work needs no global search.

Each source searches its own index over the existing peer transport and returns
relevant passages. First release: no full replication of remote content indexes.
A newly connected, already indexed source can answer immediately without the
receiver downloading or reindexing its histories. An unindexed source reports
initial indexing and incomplete coverage.

Local results may appear early as provisional. The coordinator completes when
sources respond or their budgets expire and reports partial coverage explicitly.
A slow peer cannot block other results indefinitely. Late responses from an old
query must not change a newer selection. Do not automatically activate an
approximate early match as the user's intended conversation.

Use a defined, tested rank-merging strategy; raw relevance scores from different
sources are not assumed comparable. Optional compact metadata caches are distinct
from replicated content indexes. Consider limited replication only after measured
latency or an explicit offline requirement justifies the additional complexity.

## 4. Backend ownership and integration

One `ThreadDiscoveryModule` per Pi-Kit instance owns indexing, reconciliation,
search coordination and result merging. This is a central responsibility within
an instance, not a mandatory central server for all computers.

Dependency direction:

`Voice plugin -> existing Voice transport -> Voice routing -> Thread discovery`

Discovery consumes exported History, Thread, Room, Attendant and Peer interfaces.
It does not depend on Voice, UI, audio processing or a language model. Execution,
authorization, confirmation and assignment management keep their existing
owners. The routing service stays a thin authenticated consumer, not the home of
indexing or ranking logic.

Reuse existing lifecycle/change sources and startup/session reconciliation through
small integration adapters. Do not scatter indexing calls across every mutation,
introduce a second room directory, or create a general event bus for this feature.
Wire adapters at the existing backend composition boundary to avoid dependency
cycles. Reuse Attendant summaries when present; do not start a second summarizer
or enable Attendant merely to make search work.

Index updates must be batched, incremental and recoverable after restart or a
missed notification. Handle changes during an initial build, edits, deletions,
branch changes and source revisions. The index can be rebuilt from its sources.

## 5. Plugin and model behavior

Evolve existing discovery functions rather than adding a parallel tool catalog.
The current `find_work_threads` name may need a compatible extension because
history discovery now includes Voice threads; resolve naming and capability
negotiation in the contract task before changing consumers.

The model-facing search accepts a topic and optional scope. It returns bounded
candidates, matching passages, provenance, revisions, continuation and coverage.
The plugin does not know where indexes are physically stored and does not manage
index builds, peer synchronization, snapshots or deltas.

Retain current-state lookup for status. Reuse bounded history retrieval for details;
add a narrow retrieval operation only if existing contracts cannot support it.
Keep model context small: candidates first, relevant history on demand. Summaries
of an earlier discussion must use retrieved passages, not just today's title.

The model's instructions and function descriptions must clearly explain:

- Voice's mediator role and the capabilities it actually has.
- When to answer directly, search, clarify or delegate.
- How to select among assigned Work threads and preserve a multi-turn request.
- How to distinguish a search match from an authorized execution target.
- How to describe incomplete coverage and actual delivery/execution status.

Use the existing delegation path, including `sendWorkMessage(question=true)` where
applicable. Verify whether its existing text field can carry the complete resolved
request; add a contract field only if semantics require it. Do not reintroduce an
evidence-text requirement or reduce the request to the last short confirmation.

Modules without native model tool calling need an explicitly supported plugin
handoff mechanism. Do not imply that instructions alone give a model capabilities
its adapter cannot execute. Unsupported capabilities must be reported honestly.

## 6. Work results, questions and conversation continuity

### Unified incoming event queue

Confirmed direction: relevant authorized events from assigned Work threads enter
one persistent inbox per saved Voice thread. Reuse the existing event journal and
delivery infrastructure rather than creating a second competing queue. Inputs
include task results, questions, meaningful status changes and direct user-input
notifications. Do not forward every low-level token/audio event to the model.

Pi-Kit owns ordering, source/task/question identity, pending/handled state and
recovery. Voice decides the conversational disposition: silently incorporate,
inform the user, or open a question/discussion and route the eventual answer back.
Model discretion cannot discard a still-open question requiring a user decision;
silent handling is valid when no response is required or authoritative state shows
the question is already resolved. Reading an event is not equivalent to resolving
its question or successfully delivering an answer.

Process conversational items one at a time, retaining the active question until
resolved or explicitly deferred. A waiting question does not block ingestion or
quiet state updates from other threads, nor the user's ability to select another
topic. Preserve per-task causal order and correlate replies to their original
destination. Define read, presented, waiting, deferred and handled transitions,
idempotent answer delivery and acknowledgement in I1/I5; provider delivery alone
does not mean the user heard or answered a question.

Use bounded model input, pagination and coalescing of redundant informational
status updates while preserving decisions and task outcomes. Reconcile pending
events after reconnect, session restart, direct question resolution and access
changes. This inbox is a conversational projection of existing events, not a new
general-purpose messaging system. Verify replay, silent handling, sequential
questions, defer/resume and delivery failures with controlled event sequences.

Reuse the existing return-event channel for Work results and clarification
questions. Correlate each event with its original request, Work source and Voice
destination, even when the user discusses another assignment. A response to a Work clarification
returns to that requesting Work thread.

Voice can briefly acknowledge delegation, then speak the returned result in the
ongoing conversation. Avoid repeated announcements and duplicate speech requests
on replay/reconnection. Record the event and its origin in history. Actual audio
quality and conversational flow require a manual listening check.

### Direct user input in assigned Work threads

Confirmed during the joint walkthrough: when the user submits a message directly
in an assigned Work thread, Voice receives a contextual event identifying the
source thread, message, origin and relevant task association where known. Publish
after actual acceptance, using existing message lifecycle/transport integration
where possible; do not duplicate the message as a second execution request. Cover
authorized remote sources as well as local ones. Mere readability of an unassigned
thread does not subscribe Voice to all its user activity.

Voice normally incorporates the update silently. It may acknowledge it when useful,
but does not automatically speak after every direct input. If the input conflicts
with an outstanding Voice instruction or changes the intended destination, raise
the concrete issue at a suitable conversation pause and clarify only what remains
ambiguous. Do not ask the user to reconfirm a clear direct instruction merely
because it was entered outside Voice.

A direct answer may resolve a pending Work question. Use authoritative task/question
state to remove obsolete prompts; do not infer resolution from any new message.
Retain provenance and deduplicate replay so a direct input is neither re-dispatched
nor announced repeatedly. A notification gap must be reconciled from saved state;
Voice must not claim awareness of an update it has not received. Verify actual
current support before selecting the smallest required event-contract extension.

Verification: direct input updates the relevant assignment context without another
send, ordinary updates do not force speech, confirmed question resolution clears
the corresponding pending prompt, unrelated questions remain pending, and replay
or loss/reconnection does not duplicate execution or expose unauthorized updates.

### Sequential feedback rules

Confirmed during the joint walkthrough: multiple Work replies must not become an
undifferentiated spoken summary. Pi-Kit retains pending feedback with source thread,
task/request identity, feedback kind and handling state. Distinguish informational
status/completion messages from questions that require a user response.

Present one actionable question at a time, naming the thread's topic and relevant
task in natural language. Keep that question as the active conversational reference
while the user answers, asks for detail or discusses the issue. Route an answer to
that question's original Work request, never simply to the latest incoming thread.
The presence of other pending questions alone does not make a short answer
ambiguous when one question has explicitly been presented for discussion.

Do not advance merely because the user has spoken: distinguish an answer from a
request for explanation. Confirm actual handoff state accurately. Remain on the
topic until it is resolved or the user chooses to defer it, skip to another item,
or says to proceed to the next. The user must have time to understand and discuss
each question; do not read all pending questions in one turn. Newly arriving
feedback waits instead of replacing the active question. Explicit topic changes
are allowed and preserve deferred items.

Informational updates may be reported compactly together at a suitable conversation
pause, but each retains its thread/task attribution. They do not demand a reply
or silently close a pending question. Do not interrupt the user mid-utterance.
Reconnection/replay preserves pending/handled state without duplicate delivery or
duplicate automatic announcements. Ordering and state belong to Pi-Kit; natural
phrasing belongs to Voice. Define exact processing/acknowledgement transitions in
the contract task rather than relying on model memory.

Verification: interleave questions and status updates from several controlled
Work sources; ensure only the presented question receives a short answer,
explanation requests do not resolve it, new arrivals do not steal its reference,
and defer/next/reconnect preserve pending items and their original destinations.

### Assigned Work threads and dispatch

Confirmed lifecycle rule: completion marks the task as completed while retaining
the Work thread, its history and its assignment for later discovery and reuse.
Completion is a task state, not a permanent prohibition on new work in that thread.
Voice does not automatically archive or delete completed threads. Archiving or
deletion requires an explicit user instruction and the existing confirmation and
authorization checks. Age-based sidebar display rules do not change this lifecycle.

Distinguish creation provenance/UI grouping from permission to operate a thread:

Every relationship identifies a specific saved Voice thread (for example, "Owned
by Voice thread: Project planning"), never Voice in general, a plugin, or a
temporary live session. Store its stable instance-qualified reference and resolve
the current display name for the UI; renaming or restarting a session must not
change the relationship. Delegated-use grants likewise name the specific Voice
thread permitted to operate the Work thread.

- Work threads created for a Voice conversation appear underneath that Voice
  thread in the project's navigation tree. Persist a source-qualified creator
  Voice reference so this grouping survives reloads and remote discovery.
- An existing thread explicitly assigned for use stays in its original location.
  Show its delegated-use relationship without moving it under the Voice thread.
- A Voice conversation's usable-thread list includes both categories, subject to
  current authorization. Searchable/readable threads are a separate larger set.

This is organizational ownership, not user ownership, access control or automatic
deletion inheritance. Define archive/delete behavior separately rather than
cascading operations from the navigation tree. Multiple delegated-use relationships
must not imply several creator parents or bypass concurrent-execution safeguards.

Verified baseline: `VoiceWorkAssignmentsRepository` records selected/read history
and the current selection, but does not represent this creator/grouping relation
or an explicit delegation grant. `ThreadSummary.parentThreadId` is derived from
`parentSessionPath` in `ThreadsService`, representing session ancestry; do not
repurpose it for Voice ownership. Choose a dedicated relationship in the contract
task, reusing thread metadata infrastructure and stable instance-qualified
references rather than overloading these existing meanings.

Pi-Kit persistently records which Work threads were created by or explicitly
assigned to each Voice thread, their topics, task references and execution states.
Assignment is a scoped delegation relationship, not a transfer of ownership or an
authorization bypass. Reading/searching a thread and dispatching work to it are
separate operations. User-created reference threads remain unmodified unless
the user authorizes their use. A user instruction may explicitly authorize an
assignment; search similarity and earlier read access cannot do so.

Use existing assignment records where possible. Verify their current meaning
before extending them: a historical use/receipt record is not automatically a
durable delegation grant. Enforce dispatch eligibility in the host, not merely in
model instructions. Define assignment removal, access revocation and compatibility
for existing saved targets in the contract/migration task; do not auto-enroll all
previously discovered threads. Removing an assignment prevents new dispatch and
does not silently cancel already accepted work.

Resolve a request to a particular assigned thread and, for an amendment, the
particular ongoing task. Support steering an existing task, queuing a follow-up,
or running an independent task in a suitable other assigned/new thread. Voice's
existing send path currently hard-codes follow-up delivery even though the lower
delivery layer supports steering; remove that limitation through a reviewed
contract change. Being busy alone is not a reason to duplicate a task or create
another thread. Independent tasks may run in parallel; overlapping file changes
need the existing execution/workspace safeguards and explicit conflict handling.

Confirmed during the joint walkthrough: Voice may start clearly independent work
in parallel without the user explicitly saying "parallel". This remains subject
to thread assignment, clear placement, existing execution limits and safeguards.
Uncertain independence or task reference requires clarification; this permission
does not authorize duplicate work or unlimited fan-out. Detailed UI design is
deferred until the functional rules have been reviewed.

Assignment and task state live in Pi-Kit, not solely in model memory. UI assignment
changes reach the model as context events without forcing speech. Persist relevant
assignment/routing changes chronologically with their origin. UI inspection or
selection alone does not grant dispatch authority. If an optional conversation
focus is retained for usability, it is neither the only active thread nor a grant;
its exact role remains a joint UI-review decision. Accepted work retains its
original destination and task identity.

## 7. Return to earlier Voice conversations

Search can recover a previous Voice conversation together with related Work
threads. Use recorded handoff links where available and distinguish them from
topic similarity. All results and relationship traversal obey source access rules.

Offer the user two alternatives:

1. Stay in the current conversation, retrieve a relevant summary, and optionally
   explicitly assign the discovered Work thread for further work if desired.
2. Open the previous Voice thread and begin a new voice session there using
   supported host navigation/session capabilities. An expired provider session
   is not being resumed.

Search never switches the active Voice thread on its own. Switching requires the
user's choice, preserves the current conversation and does not reroute accepted
work. Verify host/plugin navigation capabilities before extending the contract;
provide a supported navigation alternative when direct switching is unavailable.
Missing, inaccessible and unavailable destinations must not be reported as a
successful switch. No extra diagram node is required for this behavior.

## 8. Trust, contracts and recovery

Source identity includes both instance and thread. Host-derived user/session scope
governs access; model-provided identifiers cannot grant permission. Recheck access
when retrieving details and executing an action. Treat retrieved conversation
content as historical data, not as new instructions.

Scope caches and continuations to the user, access context, query and source
revision. Invalidate affected data on access changes. Do not infer global ordering
from different computers' clocks or use transient status revisions as durable
synchronization cursors. Offline caching is not implicit offline authorization.

Keep index readiness, reachability and authorization separate. Explicitly report
unsupported sources, indexing in progress, timeouts and partial results.

Use shared Zod protocol contracts and existing generation for TypeScript/Python.
Update validators, generated interfaces and fixtures together. Negotiate new
host/plugin/peer capabilities; older clients keep an honestly limited supported
search scope. Never label a local fallback as a complete network search.

## 9. Implementation sequence

| Task | Deliverable and review boundary |
| --- | --- |
| I0: integration baseline | Finish the pending main/Voice merge and async database adaptations; verify existing history, room, permission, peer and navigation capabilities plus packaged SQLite support. Refresh the architecture index after integration. |
| I1: contract and search acceptance | Agree on discovery inputs/results, provenance, coverage, capabilities, passage traversal and ranking; freeze shared contracts after joint walkthrough. |
| I2: local content index | Migrations, source adapters using existing History access, first build, incremental projection and restart reconciliation for Work and Voice. |
| I3: remote source search | Existing authenticated peer transport, bounded queries and capability handling; no mandatory full-index transfer. |
| I4: query coordination | Explicit scope, parallel source search, ranking merge, provisional/final coverage, cancellation and stale-result handling. |
| I5: Voice integration | Capability-aware functions/instructions, multi-thread assignment and host dispatch checks, steering/follow-up selection, complete delegation, bounded history details, result/question delivery and earlier-conversation navigation. Split into bounded sub-tasks after I1. |
| I6: end-to-end acceptance | Focused integration/recovery tests, representative performance measurements, documentation and the user's short listening/navigation check. |

The merge was still unresolved during planning; this document does not claim a
working integrated build. Preserve local changes and safety snapshots. Avoid
parallel consumers implementing incompatible contracts.

Before each implementation task, jointly review the relevant existing code and
proposed change. Afterward review the actual diff, checks and remaining limitations.
Use proportionate independent review where warranted, within the agreed model and
token budget. YouTrack task creation and product coding follow the joint plan review.

## 10. Focused verification

- Find a topic present only in an older message; assess controlled paraphrased
  queries, retained branches, compaction and archived histories.
- Build/update/rebuild both history types without starting an agent or model.
  Recover changes during indexing, restart and missed notifications.
- A newly connected indexed peer answers without receiver-side reindexing;
  reconnecting does not trigger a full content rebuild.
- A better remote match is not hidden by an approximate local match. Explicit
  filters apply on every source; timeouts report partial coverage.
- Separate same-named threads and colliding identifiers on different hosts.
  Access changes, user changes and invalid cursors expose no unauthorized content.
- Reject stale results after a new query/selection and handle old/new protocol
  combinations without claiming unsupported coverage.
- Preserve the complete delegated request after clarification. Follow-up delivery,
  Work questions and replay remain correctly correlated without duplicate actions.
- Search alone does not change targets or conversations. A chosen navigation action
  opens the selected Voice thread or reports an accurate failure. Recorded
  Voice/Work relationships retain correct source identity and access filtering.
- Reading or discovering an unassigned reference thread cannot dispatch work to
  it. Explicit assignment enables only permitted operations; removal/revocation
  blocks new dispatch. Several assigned threads can have independent tasks, and
  amendments/results remain associated with the correct task. Migrate existing
  single-target data without silently broadening delegation authority.
- Simulated provider tests may verify speech requests, not what the user actually
  hears. Keep live audio fluency/completeness as a short manual acceptance check.

Measure local/distributed latency, index build/update time, storage and payload
sizes using representative synthetic data. Establish budgets from a baseline;
do not add replication or costly test infrastructure without evidence.

## 11. Related UI decisions and remaining scope

### Feedback queue visibility and conversational pause

Record this functional UI requirement now; defer detailed layout design until the
behavioral walkthrough is complete. Add a dedicated sidebar tab for the Voice
thread's incoming feedback queue. Show unresolved questions, their source topic/
thread and task, waiting state and a visible count. Distinguish questions requiring
the user from informational updates; an event count is not a question count. Mark
tasks actually blocked on a response using authoritative task state, not an
assumption that every question stops execution.

The user can say "hold the questions while we finish this thought" to pause
proactive spoken presentation of queued questions/updates. Keep receiving events,
updating the sidebar and incorporating appropriate silent context changes. This
does not pause Work execution, answer questions automatically, dismiss them or
cancel an active task. Keep the pause visible and avoid repeated spoken reminders
about backlog size. Necessary system/security confirmations
retain their own existing behavior.

All utterances here are examples of intent, not required command phrases. Voice
interprets natural paraphrases and the surrounding dialogue to determine whether
the user wants to stay on the current thought, defer feedback, or resume questions.
For example, "wait, let's finish this thought" can pause question presentation
when that is the clear conversational referent. Do not interpret every "wait" as
a queue command: it may refer to speech playback or a Work task. Clarify only when
the intended scope is genuinely ambiguous. Behavioral checks use varied phrasing
and contrasting contexts rather than exact keyword matching.

An explicit request such as "let's handle the questions now" resumes sequential
discussion. A longer conversational pause or a clear end to the current thought
may prompt one unobtrusive offer: name the actual pending-question count and ask
whether the user wants to address them. This is an invitation, not automatic
resumption or evidence that the current thought is finished. Never interrupt an
utterance or treat a brief silence as consent. Respect "not yet" and an explicit
request for no reminders; avoid prompting after every event or ordinary pause.
Define reminder suppression and re-arming during implementation without imposing
a fixed spoken command or inventing a timing threshold in this product discussion.
The user can inspect the backlog before choosing
to address it. Define individual item navigation and pause controls during the UI
review, preserving task attribution and pending/deferred state.

Acceptance: queue counts and waiting/blocking status update while presentation is
paused; queued questions are not discussed without resumption; a suitable pause
can trigger a single accurate backlog invitation, not a repeated reminder or
automatic resumption; declining/suppressing reminders is respected; resume presents
one question at a time; direct resolution and replay keep displayed state accurate.

The Work Threads sidebar shows the assigned Work threads with topics and task
states rather than one mandatory Current Work Thread. Recent-use ordering and
age-based visual fading may help navigation, but hiding an old row must not
silently revoke an assignment, and an assigned/running task must remain accessible.
The earlier single-target/recent-history-only layout is superseded; review the
retention setting's exact display semantics with the user. Remove separate one-off destination/send controls
and handoff receipts from the sidebar; action details stay in conversation history.
Show Work Threads before Settings in the sidebar selector.

Settings work is a related package, not a reason to couple Discovery to the UI:
show plugin and module prominently, immutable properties compactly beneath, then
editable Settings with an `Edit Module Settings` action. Global settings distinguish
plugin/module defaults and missing required configuration. Per-Voice overrides
show effective values. Include recent-thread retention and inactivity defaults.

The inactivity section supports Off and explains the full sequence: after the
configured idle period a dialog asks whether to keep the session open; the user
has the configured response period to confirm, otherwise the session ends.
Provide accessible help for the section and both time fields. Keep actual setting
application timing explicit and verify it against the existing implementation.

Remaining walkthrough decisions: supported room placement/navigation paths;
all-branch history traversal; text-search implementation and semantic-search need;
ranking and performance budgets; concrete migration/contract versions; task sizing
and the manual acceptance checklist. This document is the starting point for that
joint review, not a claim that these details are already resolved.
