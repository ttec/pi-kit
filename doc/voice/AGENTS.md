# Voice extension development instructions

## Scope

These working agreements apply only to the Voice-thread extension: its plugin,
backend, frontend, contracts, integration adaptations and documentation. Voice code
spans several repository directories; scope is determined by the task, not only
by this document's directory. They do not establish development policy for
unrelated Work-thread, Room or other Pi-Kit features. In mixed tasks, apply these
agreements to the Voice work and preserve upstream behavior elsewhere.

# Pragmatic engineering

Prefer the simplest maintainable solution that covers normal use. Evaluate an
edge case by its plausible likelihood and concrete impact before adding guards,
recovery protocols or extra abstraction. Do not add elaborate machinery solely
for hypothetical, very rare or low-impact failures. Accept and briefly document
small residual risks instead, including relevant assumptions; do not claim a
measured probability or guarantee without evidence.

Reuse existing upstream mechanisms. Additional safeguards must justify their
maintenance cost with a concrete requirement or meaningful failure consequence.
Keep checks proportionate to the change, and do not expand an integration task
into an unrequested reliability framework. Apply this alongside the user's
explicitly accepted tradeoffs and existing access-control requirements.

# Feature-first implementation and joint risk review

Balance KISS with separation of concerns: give responsibilities clear homes, but
do not multiply layers, abstractions or files without a concrete maintenance
benefit. Neither principle is a reason to maximize or minimize file count.

If a solution becomes complex or expensive, reconsider the approach before
continuing and actively look for a simpler alternative that still delivers the
feature. If materially different options remain and the right choice is uncertain,
ask the user a focused question with a brief explanation of the tradeoff and a
recommendation. Do not commit to an elaborate architecture merely because work
has already started. Resolve routine implementation details autonomously.

Implement the agreed feature's primary behavior first using the existing
architecture. Record newly discovered edge cases, potential runtime failures and
reliability concerns as work proceeds, with trigger, impact, evidence/uncertainty
and a small proposed response. Do not silently expand the feature into additional
defensive machinery or stop for approval on every hypothetical concern.

At the feature walkthrough, present what works, relevant verification and the
remaining risk list. The user and agent decide together whether each extra
safeguard is worthwhile, deferred or unnecessary. Implement additional protection
after that decision rather than automatically while discovering the risk.

Fix defects that prevent the agreed primary behavior and provide its ordinary
error handling; do not label a broken core path complete. Clearly distinguish
functional completion from unresolved optional robustness work. Surface a concrete
blocking issue when it actually prevents safe progress instead of hiding it in
the final risk list.
