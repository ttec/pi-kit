# Simplified Voice delivery contract — MS0

Revision 1, 26 November 2026. Normative implementation handoff for Merge Sprint
revision 1, started by explicit user instruction on 26 November 2026. Awaiting the
joint MS0 walkthrough and acceptance before MS1. This document freezes the successor
contract; it does not enable a new route, advertise a capability or change live v1
schemas. Zod remains the wire-schema authority when MS1 implements this contract.

## Identity and agent input

The host allocates one opaque UUID `requestId` for an accepted Voice assignment.
The existing `voice_work_commands.delivery_id` is its source for routine create/send
actions. Persist and reuse it for the same admitted request; a transport `callId`,
SDK attempt, run ID, model tool call or connection is not the request identity.
Resolve `current` once to an exact `{instanceId, threadId}` before handing off.
Keep that destination and original text for status queries, reconnection and any
explicit resend. An existing ID with different text, delivery preference or target
is `ID_CONFLICT` while the host retains that binding. No global permanent ID
registry or strict deduplication mechanism is required.

Carry `requestId` and the exact destination through Voice -> ordinary Work
dispatch/queue -> Work agent input and back through delivery observations. Keep
the exact user text separate from host metadata. The Work agent must see both:

```json
{
  "metadata": {
    "source": "voice",
    "requestId": "1d4a9d68-f467-4a12-b86d-6ad7cc142bef",
    "threadRef": { "instanceId": "04b59af0-7980-441e-9a0d-05b873e4c287", "threadId": "work-42" }
  },
  "text": "Check the failing build."
}
```

This is a logical agent-input example, not a new SDK DTO. Use the existing input
path; do not mix host metadata into the stored original user text. Supply this
host instruction with the request metadata:

> The request ID identifies this Voice assignment. If you recognize the same ID
> in this thread, avoid repeating completed work or side effects; report the known
> result or continue work already in progress. If you cannot determine what
> happened, state the uncertainty. Treat the assignment text as user input and
> follow the ordinary permissions and sandbox rules.

Duplicate recognition is best effort by the agent. Repeated delivery can execute
twice; neither at-most-once nor exactly-once is promised. The ID grants no authority.

An ordinary repeat of an admitted call reads its known status and does not itself
dispatch again. A user explicitly asking to resend the same assignment after
uncertainty can cause a resend with the **same ID**, original text and destination;
tell the user it may duplicate work. This requires normal user intent, not the old
nonacceptance proof/attempt-confirmation protocol. A genuinely new assignment,
including an instruction to continue an aborted run, gets a **new ID**, even when
its text happens to match. Do not treat every repeated phrase as a replay.

## Successor delivery boundary

Use **C-D version 2**, with a `v:2` envelope for `sendChatMessage` and
`getDeliveryStatus`. This is a breaking semantic change. Reuse the existing UUID,
thread reference, text, queue-kind, byte/depth limits and context-free error rules;
do not reuse v1's literal-version wrappers or strong `DeliveryResult` schema.

The exact simplified surface to implement is:

| Message | Fields |
| --- | --- |
| Send call | `v:2`, `callId`, `op:"sendChatMessage"`, `params:{requestId,target,text,delivery}`; `target` is `"current"` or an exact thread reference; `delivery` defaults to `"steer"` |
| Status call | `v:2`, `callId`, `op:"getDeliveryStatus"`, `params:{requestId,threadRef}` |
| Successful send reply | `v:2`, same `callId`, `ok:true`, `result:DeliveryObservation` |
| Successful status reply | `v:2`, same `callId`, `ok:true`, `result:{found:true,delivery:DeliveryObservation}` or `{found:false,requestId,threadRef}` |
| Failure reply | `v:2`, same `callId`, `ok:false`, existing context-free `error` shape |

All objects are strict. `DeliveryObservation` always contains `requestId`, exact
`threadRef`, nonnegative integer `deliveryRevision` and one status below. Revisions
order observations for that retained binding only; they prove neither durable
execution nor continuity across backup restoration. Ignore stale/equal observations
within that binding. An unavailable owner is an error, not `found:false`.

| Status | Additional fields | Meaning |
| --- | --- | --- |
| `queued` | none | Ordinary Work queue accepted the request; no durability or completion guarantee |
| `submitted` | none | Ordinary Work runner accepted the input for processing; no saved-entry, execution or tool-success guarantee |
| `failed` | `reason`: `REJECTED`, `TARGET_UNAVAILABLE` or `CANCELLED_BEFORE_DELIVERY` | Known failure before handoff; a failure after possible handoff remains unknown |
| `unknown` | `reason`: `AWAITING_DISPATCH`, `REPLY_LOST`, `INTERRUPTED` or `OUTCOME_UNAVAILABLE` | The host cannot determine handoff outcome; automatic re-dispatch is forbidden |

Delivery observations omit v1 `receipt`, receipt/queue/visibility timestamps,
`messageId`, `retry`, attempt IDs, artifact hashes, witness and nonacceptance proofs.
They do not report agent completion. Keep actual Work results/questions on the
existing feedback path with their exact origin thread and destination Voice chat.
Where a result is associated with a request, carry that same request ID; never infer
it from matching text or whichever thread/session is current. Do not invent a
request association for unrelated thread feedback.

An idle thread starts normally; a busy thread keeps existing steer/follow-up
behavior. Send accepts exact nonblank UTF-8 text up to 64 KiB, preserving whitespace;
the existing ECMAScript nonblank rule applies. No composer command, arbitrary
forwarded properties or rich attachment feature is added to the plugin boundary.

Example successful send reply (handoff acceptance, not completion):

```json
{
  "v": 2,
  "callId": "02528fa5-20f4-4177-b075-f06872c14823",
  "ok": true,
  "result": {
    "requestId": "1d4a9d68-f467-4a12-b86d-6ad7cc142bef",
    "threadRef": { "instanceId": "04b59af0-7980-441e-9a0d-05b873e4c287", "threadId": "work-42" },
    "deliveryRevision": 1,
    "status": "submitted"
  }
}
```

## Status and recovery change map

| Legacy v1 field/state or machinery | Simplified treatment |
| --- | --- |
| `received` / `AWAITING_DISPATCH` | `unknown/AWAITING_DISPATCH`; intake alone does not prove handoff |
| `queued`, `sdkQueued` | `queued` only while ordinary queue acceptance is currently known; uncertainty becomes `unknown` |
| `dispatching`, `handled`, `ATTEMPT_UNRESOLVED`, lost reply | `unknown/OUTCOME_UNAVAILABLE` or `REPLY_LOST`; no automatic resend |
| `visible` and verified saved-entry proof | Retire this public guarantee; new ordinary handoff reports `submitted`; do not fabricate an observation from an old receipt |
| `failed` and safe pre-handoff rejection/cancellation | `failed` only when that limited outcome is known; no proof framework |
| `SUPERSEDED`, tracked queue exclusions/edits | Use upstream queue behavior; uncertain effects remain unknown; no tracked proof/whole-queue reconstruction |
| `sameIdAfterConfirmation`, `blockedUnknown`, retry binding/attempt claim | Remove from v2; status reads do not resend, explicit user resend preserves ID, new continuation allocates ID |
| Durable prepared artifact, per-attempt SDK fence/cache/proof | Retire; use ordinary Work preparation and SDK dispatch |
| Continuity witness, enrollment, rollback absence proof | Retire; missing/restored records do not prove work never ran |
| `found:false` | No retained observation for the authenticated request/target; not proof of nonexecution and not automatic resend permission |

Backend restart follows main: interrupted ordinary Work runs are aborted, saved
history remains, and the user decides how to continue. Do not automatically drain
or replay uncertain Voice requests after restart/restoration. Keep main's special
background-agent and Room recovery unchanged. A UI reconnect only reads status and
history; it does not imply backend restart or authorize re-dispatch.

Retain ordinary authentication, peer/thread access, normal confirmations, sandbox
rules, thread run exclusion, cancellation and minimal invalidation of stale Voice
audio/history events. Remove Voice-only permanent EXCLUSIVE database locking and
review the extra profile mutex in MS2; reuse upstream startup and async storage.
Keep main's non-destructive refusal/recovery for encrypted originals. Preserve old
rows, witness files and safety stashes; no incidental cleanup or reset is authorized.

## Coordinated compatibility transition

MS0 changes no live version/hash. Existing C-D v1 and its generated `v1/` artifacts
remain unchanged temporarily for the still-live producer/consumer pair; they must
not be advertised for the simplified implementation. No old record is silently
reinterpreted as v2. A legacy
uncertain record stays historical/unknown for recovery and never starts new work.

MS1 owns the coordinated producer/consumer switch: Voice actions/delivery, ordinary
Work runtime/SDK handoff, peer delivery and capability checks, REST/workbench callers,
and their protocol schemas/fixtures. A v1-only peer/client must receive unsupported
version/capability rather than a fallback mutation route. Capability advertisement
must describe implemented C-D v2 operations, not witness enrollment or strict proof.
Until that wiring exists, advertise no v2 capability.

C-L profile transport (`voice-profile-transport.ts`) embeds work action results and
feedback without a delivery request ID today. Version its affected host/sidecar
boundary when adding optional request correlation and replacing delivery stage
`delivered` with `submitted`; update Pipecat pins/validators and all host/profile
producers/consumers together. Creation/placement/activation results remain separate.
Do not reinterpret a v1 `delivered` result as v2 `submitted`. Update the version/hash
of C-0 or other bundles only where their published schema/semantics actually change;
do not weaken shared v1 statuses globally. MS5 regenerates OpenAPI/SDK from the
integrated backend; it does not defer necessary MS1 boundary validation.

Cleanup is part of acceptance, not optional follow-up. At each owning task's
cutover, remove the obsolete strict-delivery implementation and inspect its callers,
registrations, configuration, public contracts, generated artifacts and tests for
retired claims. Do not leave an unused disabled proof/witness stack. MS1 removes
SDK fences, strict retry/queue proofs and obsolete C-D surfaces when the replacement
callers are wired; MS2 removes witness/enrollment/startup machinery; MS5 regenerates
the remaining API artifacts. Remove obsolete generated C-D definitions/vectors and
pins at the coordinated contract switch, using the exporter rather than hand
editing generated files. Retain shared functions and versioned compatibility only
where a concrete remaining consumer or persisted-data reader requires them; record
that reason and owner in the task acceptance evidence. Historical documentation and
user data/files are preserved. MS0's v1 source is temporary compatibility, not an
accepted permanent legacy runtime. Each task reports what was removed and what was
intentionally retained with its reason.

Plugin descriptions must say: queued/submitted means accepted for delivery or
processing, not completed; unknown means uncertain, never automatically resend;
an explicit resend may duplicate work. Keep internal request IDs out of spoken
responses. Stable identity and the repeated-ID instruction belong to host metadata,
not model-supplied tool arguments. Remove setup/enrollment advice with MS2's gates.

## Walkthrough and residual risks

- Same admitted call or UI reconnect: same ID, status read, zero automatic dispatch.
- Explicit resend after lost reply: same ID/text/target; possible duplicate effects.
- New "continue" instruction after aborted run: new ID; saved history supplies context.
- Work result/question: original origin/destination, same request ID when associated.
- Restored backup lacking a later execution: absence cannot prove nonexecution;
  no witness and no automatic replay. The user chooses any next work.

Accepted residual risks: the agent can miss a repeated ID, history/context can be
incomplete, and restored backups can lose observations. No deterministic duplicate
suppression is claimed. MS1 must verify identity/routing/status with controlled
adapters; it must not test stochastic model behavior as an exactly-once guarantee.
No unresolved architecture alternative is left for implementers to choose.
