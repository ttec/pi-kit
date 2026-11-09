# T17 caller-bound delivery prerequisite

This component implements the accepted R2 prerequisite for T20 from base `c389a3a77d3c9e72d3c6113c11652a3bcb289686`. The R2 SHA-256 is `2a9c0d51d67ebda44d7d4cab7d0e1f058970e5b23c855e92abdcef41b8821107`.

## Host ports

- `receiveAndQueue` accepts the exact actor and original intake with one receipt, ordered outbox entry, and optional local Voice sender and handoff. A matching observation leaves the register and witness untouched. T20 attaches its observer before signaling its scheduler.
- `prepareSenderOnce` creates one remote sender and Voice handoff before transport. `readOriginalSender` resolves the retained caller and target before invoking current access. `statusForCaller` and `readRetryCandidate` use neutral unavailability when the actor, target or independently retained absence evidence cannot be established.
- `retryConfirmed(scope, assertAccess, lookup, onAccepted?)` checks consumed replay before looking up pending consent or checking runtime readiness. Verified pending retries enter the same preparation lane as the ordinary and recovered drain. The final `commitConfirmedRetry` rechecks exact access, predecessor or absence, proof and receiver deadline before advancing the witness. The winning transaction binds the staged artifact, claims an attempt and consumes confirmation together. The optional host notification runs once after the durable claim and in-memory invocation setup. The returned promise settles the handoff with an accepted or observed delivery projection, or rejects on denial or handoff failure. Notification failure does not change the durable outcome.
- `retireTarget` requires the host's exact execution exclusion guard. Migration `0013` preserves immutable nullable receiver actors and a durable key for each retired target. It retains internal actor-null rows and private queue lineage. Retirement scrubs operational intake and artifacts and makes the target unavailable to the caller-scoped ports.
- `setReplacementWake` installs the host's scheduler notification for committed T19 replacements. Notification runs after the synchronous edit stack. A thrown wake leaves a durable queued replacement available for recovery.

T20 owns application entry points, live authorization and consent issuance, target execution exclusion, scheduler composition and transport. Component verification uses isolated synthetic storage and the pinned offline SDK fixture.

## Verification

The actual backend Vitest configuration reproduced two failing admission regressions before implementation. The first affected run passed 175 of 177 tests across nine files, including the installed SDK process-loss scenarios. It found a receiver-scope normalization error and a test that retired the target before releasing a stalled consent lookup. The follow-up passed all 27 selected cases across three files after correcting both and adding the retry acceptance notification tests. The 54 deselected runner cases had already run in the first pass.

The focused cases inspect raw receipt, sender, prepared artifact, outbox, attempt, confirmation, handoff, lineage and external witness records. The migration test opens and reopens SQLite with both migration sets, checks actor immutability, preserves the old local sender read, and exercises the migration policy's older-set refusal. The pinned offline runner proves a single confirmed retry SDK handoff and shows that a committed T19 replacement remains recoverable after a thrown or asynchronously rejected wake. The package process-loss checks for unchanged SDK seams carry from T18 and T19.

A fresh production build passed for the backend and its ten dependency targets. Scoped lint and formatting passed, along with C-D conformance and compiled OpenAPI, generated SDK and remote allowlist drift checks. The synthetic fixture cleanup check found no retained roots or running children from these checks.

These checks use synthetic enrollment and an offline model response. The older migration-set test exercises the startup policy. The migration provides no exclusion for a process already running an older build.

## Retry privacy review correction

A missing pending authority and received mode without a retained receiver both return the same unavailable result as an inaccessible request. The private consumed lookup still returns undefined on a continuity-verified miss. Existing exact consumption and eligible received or verified-absent retries retain their separate checks. Tests compared a clean miss with an ID held by another actor, a sender reservation, and a retired target. They checked the host call, pending repository read, final commit, raw register and witness, and the absence of any runtime or acceptance call. Two cases failed before the correction. All 28 affected tests passed afterward. The earlier build, process-loss, SDK and contract evidence carries for those unchanged seams.

For confirmed absence, T20 must obtain the independently retained original from the remote sender and use receiver-only target ingress. A local Voice sender and receiver are created atomically. Browser-held bytes supply no independent provenance, and a late sender-bearing arrival cannot adopt a receiver-only row.
