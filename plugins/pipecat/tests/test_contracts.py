import json
import unittest
from pathlib import Path
from uuid import uuid4

from voice_transport.contracts import AUDIO_SCHEMAS, PROFILE_SCHEMAS, ContractError, Contracts
from voice_transport.framing import advance_cursor, advance_epoch, decode_frame, encode_frame
from voice_transport.sidecar import pairing_proof


ARTIFACTS = Path(__file__).resolve().parents[3] / "doc" / "voice" / "contracts" / "v1"


class ContractTests(unittest.TestCase):
    def test_active_target_lookup_round_trip(self):
        contracts = Contracts(ARTIFACTS)
        call = {"v": 2, "kind": "workEvents", "callId": str(uuid4()), "request": {"op": "activeTarget"}}
        self.assertEqual(contracts.validate("C-L", "VoiceProfileSidecarMessage", call), call)
        ref = {"instanceId": str(uuid4()), "threadId": "work-thread"}
        for target in (ref, None):
            reply = {"v": 2, "kind": "workEventsReply", "callId": call["callId"], "result": {"targetRef": target}}
            self.assertEqual(contracts.validate("C-L", "VoiceProfileHostMessage", reply), reply)

    def test_debug_observations_are_separate_from_dispatch_and_raw_provider_data(self):
        contracts = Contracts(ARTIFACTS)
        message = {"v": 2, "kind": "debugStep", "session": {
            "sessionId": str(uuid4()), "generation": 1,
            "voiceChatRef": {"instanceId": str(uuid4()), "voiceChatId": str(uuid4())},
        }, "turn": {"source": "microphone", "id": str(uuid4())},
            "step": {"stage": "selection", "decision": "emitted", "modelStage": "native", "tool": "sendWorkMessage"}}
        self.assertEqual(contracts.validate("C-L", "VoiceProfileSidecarMessage", message), message)
        for stage, content in [("modelCall", '{"text":"Hallo"}'), ("functionResult", '{"status":"queued"}')]:
            observed = {**message, "step": {"stage": stage, "call": 1, "tool": "sendWorkMessage", "json": content}}
            self.assertEqual(contracts.validate("C-L", "VoiceProfileSidecarMessage", observed), observed)
        specific_rejection = {**message, "step": {"stage": "noDispatch", "reason": "evidenceOverlapsMessage"}}
        self.assertEqual(contracts.validate("C-L", "VoiceProfileSidecarMessage", specific_rejection), specific_rejection)
        for forbidden in ({**message["step"], "rawResponse": "provider body"},
                          {**message["step"], "tool": "é" * 129},
                          {"stage": "modelCall", "call": 1, "tool": "sendWorkMessage", "json": "é" * 2049},
                          {"stage": "dispatch", "action": "sendWorkMessage", "args": {}}):
            with self.assertRaises(ContractError):
                contracts.validate("C-L", "VoiceProfileSidecarMessage", {**message, "step": forbidden})

    def test_caption_wire_cannot_submit_final_speech_or_typed_echoes(self):
        contracts = Contracts(ARTIFACTS)
        new_id = lambda: str(uuid4())
        message = {"v": 2, "kind": "caption", "session": {
            "sessionId": new_id(), "generation": 1,
            "voiceChatRef": {"instanceId": new_id(), "voiceChatId": new_id()},
        }, "update": {"utteranceId": new_id(), "role": "user", "revision": 1,
                      "phase": "partial", "text": "Hello", "presentation": {"blockOrder": 0, "fragmentOrder": 0}}}
        self.assertEqual(contracts.validate("C-L", "VoiceProfileSidecarMessage", message), message)
        for changes in ({"phase": "final"}, {"inputId": new_id()}, {"text": "é" * 4097}):
            with self.assertRaises(ContractError):
                contracts.validate("C-L", "VoiceProfileSidecarMessage", {**message, "update": {**message["update"], **changes}})

    def test_published_vectors_for_enabled_shapes(self):
        contracts = Contracts(ARTIFACTS)
        fixtures = json.loads((ARTIFACTS / "fixtures.json").read_text(encoding="utf-8"))
        for fixture in fixtures:
            contract = fixture["contract"]
            allowed = AUDIO_SCHEMAS if contract == "C-A" else PROFILE_SCHEMAS.get(contract, ())
            if fixture["schema"] not in allowed:
                continue
            with self.subTest(vector=fixture["name"]):
                if fixture["valid"]:
                    actual = contracts.validate(contract, fixture["schema"], fixture["input"])
                    self.assertEqual(actual, fixture.get("expected", fixture["input"]))
                else:
                    with self.assertRaises(ContractError):
                        contracts.validate(contract, fixture["schema"], fixture["input"])

    def test_work_send_proposal_and_continuation_round_trip(self):
        contracts = Contracts(ARTIFACTS)
        turn = {"source": "microphone", "id": "4c4107a5-e37a-4825-ad80-223184787bec"}
        earlier = {"source": "microphone", "id": "7fc3f234-6a8f-4aac-8ea3-0d18e39e328c"}
        call = {"v": 2, "kind": "workAction", "callId": turn["id"], "turn": turn, "action": {
            "name": "sendWorkMessage", "text": "Hallo", "evidence": "ich wollte Hallo sagen",
            "continuation": {"turn": earlier, "evidence": "in Sprachtest schreiben"}, "propose": True,
        }}
        contracts.validate("C-L", "VoiceProfileSidecarMessage", call)
        with self.assertRaises(ContractError):
            contracts.validate("C-L", "VoiceProfileSidecarMessage", {**call, "action": {**call["action"], "propose": False}})
        resolution = {**call, "action": {
            "name": "resolveProposedSend", "clarificationId": earlier["id"], "send": True, "evidence": "Ja.",
        }}
        contracts.validate("C-L", "VoiceProfileSidecarMessage", resolution)
        with self.assertRaises(ContractError):
            contracts.validate("C-L", "VoiceProfileSidecarMessage", {**resolution, "action": {**resolution["action"], "text": "Ja."}})
        contracts.validate("C-L", "VoiceProfileHostMessage", {
            "v": 2, "kind": "workActionReply", "callId": turn["id"],
            "result": {"status": "confirmationRequired", "clarification": {"id": earlier["id"], "field": "send"},
                       "sendProposal": {"threadTitle": "Sprachtest", "projectName": "Projekt", "text": "Hallo"}},
        })

    def test_native_work_action_requires_exact_turn_shape_and_bounded_assignment(self):
        contracts = Contracts(ARTIFACTS)
        message = {
            "v": 2, "kind": "workAction", "callId": "4c4107a5-e37a-4825-ad80-223184787bec",
            "turn": {"source": "microphone", "id": "c15c90eb-4c3d-42d1-9627-1871e234dd52"},
            "action": {"name": "sendWorkMessage", "evidence": "Send to Build:", "thread": "Build", "text": "Run the tests."},
        }
        self.assertEqual(contracts.validate("C-L", "VoiceProfileSidecarMessage", message), message)
        for changes in ({"text": "\ufeff"}, {"text": "é" * 32769}, {"requestId": message["callId"]}):
            with self.assertRaises(ContractError):
                contracts.validate("C-L", "VoiceProfileSidecarMessage", {**message, "action": {**message["action"], **changes}})
        reply = {"v": 2, "kind": "workActionReply", "callId": message["callId"], "result": {"status": "queued"}}
        self.assertEqual(contracts.validate("C-L", "VoiceProfileHostMessage", reply), reply)
        unavailable = {**reply, "result": {"status": "unavailable", "error": {
            "code": "INSTANCE_UNAVAILABLE", "recovery": "none", "message": "Tracked work delivery is not configured.",
        }}}
        self.assertEqual(contracts.validate("C-L", "VoiceProfileHostMessage", unavailable), unavailable)
        confirmation = {**message, "action": {
            "name": "confirmWorkAction", "evidence": "Archive Build and keep its worktree", "pendingId": message["callId"],
        }}
        self.assertEqual(contracts.validate("C-L", "VoiceProfileSidecarMessage", confirmation), confirmation)
        with self.assertRaises(ContractError):
            contracts.validate("C-L", "VoiceProfileSidecarMessage", {**confirmation, "action": {**confirmation["action"], "thread": "Replacement"}})

    def test_disabled_contracts_and_versions(self):
        contracts = Contracts(ARTIFACTS)
        for contract, schema, version in [
            ("C-D", "SendChatMessageCall", 1),
            ("C-W", "UnsupportedQueueSchema", 1),
            ("C-A", "VoiceAudioHandshake", 2),
            ("C-L", "VoiceSubmitTextCall", 1),
            ("C-P", "VoicePluginConfigSnapshot", 1),
            ("C-H", "GetChatHistoryCall", 1),
        ]:
            with self.subTest(contract=contract, version=version), self.assertRaises(ContractError):
                contracts.validate(contract, schema, {}, version=version)

    def test_all_unconsumed_core_and_audio_helpers_are_disabled(self):
        contracts = Contracts(ARTIFACTS)
        for contract in ("C-0", "C-A"):
            bundle = json.loads((ARTIFACTS / f"{contract.lower()}.schemas.json").read_bytes())
            for schema in bundle["schemas"]:
                if contract == "C-A" and schema in AUDIO_SCHEMAS:
                    continue
                with self.subTest(schema=schema), self.assertRaisesRegex(ContractError, "Unsupported contract boundary"):
                    contracts.validate(contract, schema, {})

    def test_published_binary_and_ordering_vectors(self):
        contracts = Contracts(ARTIFACTS)
        bundle = json.loads((ARTIFACTS / "c-a.schemas.json").read_text(encoding="utf-8"))
        for vector in bundle["semanticFixtures"]:
            with self.subTest(vector=vector["name"]):
                if vector["kind"] == "binary":
                    raw = bytes.fromhex(vector["hex"]) + bytes(vector.get("trailingZeroBytes", 0))
                    if vector["expectedHeader"] is None:
                        with self.assertRaises(ContractError):
                            decode_frame(contracts, raw)
                    else:
                        header, pcm = decode_frame(contracts, raw)
                        self.assertEqual(header, vector["expectedHeader"])
                        self.assertEqual(encode_frame(contracts, header, pcm), raw)
                elif vector["kind"] == "stream":
                    args = (contracts, vector["cursor"], vector["header"], vector.get("final"))
                    if vector["expected"] == "reject":
                        with self.assertRaises(ContractError):
                            advance_cursor(*args)
                    else:
                        self.assertEqual(
                            advance_cursor(*args),
                            None if vector["expected"] == "reconnect" else vector["expected"],
                        )
                elif vector["kind"] == "epoch":
                    args = (contracts, vector["cursor"], vector["control"])
                    if vector["expected"] == "reject":
                        with self.assertRaises(ContractError):
                            advance_epoch(*args)
                    else:
                        self.assertEqual(advance_epoch(*args), vector["expected"])
                elif vector["kind"] == "sidecarPairingProof":
                    computed = pairing_proof(
                        contracts.audio_limits["pairingProof"], vector["code"], vector["endpoint"],
                        vector["processStartId"], vector["websocketKey"],
                    )
                    self.assertEqual(computed == vector["proof"], vector["expected"] == "admit-proof-only")
