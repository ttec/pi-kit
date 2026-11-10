import json
import unittest
from pathlib import Path

from voice_transport.contracts import AUDIO_SCHEMAS, PROFILE_SCHEMAS, ContractError, Contracts
from voice_transport.framing import advance_cursor, advance_epoch, decode_frame, encode_frame
from voice_transport.sidecar import pairing_proof


ARTIFACTS = Path(__file__).resolve().parents[3] / "doc" / "voice" / "contracts" / "v1"


class ContractTests(unittest.TestCase):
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

    def test_work_proposals_are_bounded_and_cannot_choose_a_target(self):
        contracts = Contracts(ARTIFACTS)
        schema = "VoiceProfileSidecarMessage"
        message = {
            "v": 1, "kind": "proposeCurrentWork", "callId": "4c4107a5-e37a-4825-ad80-223184787bec",
            "text": "  inspect the current failure  ",
        }
        self.assertEqual(contracts.validate("C-L", schema, message), message)
        for invalid, fields in (
            ("provider-supplied target", {"target": "current"}),
            ("blank text", {"text": "\ufeff"}),
            ("oversized UTF-8", {"text": "é" * 2049}),
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ContractError):
                contracts.validate("C-L", schema, dict(message, **fields))

    def test_disabled_contracts_and_versions(self):
        contracts = Contracts(ARTIFACTS)
        for contract, schema, version in [
            ("C-D", "SendChatMessageCall", 1),
            ("C-W", "TrackedQueueSnapshot", 1),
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
