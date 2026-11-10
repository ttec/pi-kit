# Desktop approval for voice work proposals

The modular Pipecat model and the GPT-Live delegation backend expose `propose_current_work`. The function accepts up to 4096 UTF-8 bytes of nonblank text. The host derives the source session and currently selected work target. A provider receives only an acknowledgement that a proposal is staged for desktop review.

The desktop displays the original proposal text and its target before presenting an approval or decline. The host allows one pending proposal per live session for up to 60 seconds, caps active slots and rate-limits calls. Ending or revoking a session retires its proposals. Changing the target invalidates the pending proposal when read or decided. An approval consumes its proposal before handing the unchanged text, host-generated request ID and exact target to durable delivery using follow-up mode. An uncertain result is observed via the original receipt and cannot be resubmitted through the proposal path for that session.

The existing workbench retry confirmation is separate. The voice proposal has no provider-supplied target, retry authority or automatic send. The provider's interpretation of spoken or typed requests remains a field check.

Backend TypeScript and both approval cases passed. The offline sidecar suite and three locked-profile checks passed, including native GPT-Live construction, exact typed input correlation, and a modular ready/flush cycle. Generated C-L validation passed and rejects blank, oversized and target-bearing proposal frames.
