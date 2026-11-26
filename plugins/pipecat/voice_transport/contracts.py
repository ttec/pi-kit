"""Pinned generated shape validation with explicit portable semantic checks."""

import hashlib
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator, FormatChecker, ValidationError, validators


ARTIFACTS = Path(__file__).resolve().parents[3] / "doc" / "voice" / "contracts" / "v1"
DIALECT = "https://json-schema.org/draft/2020-12/schema"
JS_WHITESPACE = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
VERSIONS = {"C-H": 2, "C-L": 2}
PINS = {
    "C-0": ("9e2fbe42b5bdc6132852cd042cdd3beef1e59a2923b91bb01e80dd94347ab501",
            "ae178391c3c006b283aa5f7f152c104c9a8b7e2ee713bf1c1637572fce0ce68f"),
    "C-A": ("704c05bc550acda9cb228c70c9d1a6ffc748f2eca63cf138da8ae0eac8c4c49a",
            "e4f7aafbee81c426800f767b6a740aa73f65221e421e13271021d086674cd24c"),
    "C-H": ("5e15b0abc88d5ce74b531e420ed41ce7dd0f96a3a3f1fe140c51583b7d8c40ff",
            "1df1c419de4a147877d003920ad166419e6c5dd3d410c934c5a2e6e5a385312b"),
    "C-L": ("be7a72642fe7f21819cc1d8e63d3f38abb9d951e9ba60b619b7443c8cdfcee30",
            "657902f2c660a6b54edae683dcf6a37b654455a2090615bf4d6a892fd298390f"),
    "C-P": ("b266230ad9399ec46c526cf10a767e0d15369d2b7376329743c96ba19958cf9c",
            "d36cb330aa4250deb2f903b14b3090ae658d6ef8b7b4741f42cbac7643c6818c"),
}
AUDIO_SCHEMAS = frozenset({
    "VoiceAudioConnection", "VoiceAudioHandshake", "VoiceAudioHeader", "VoiceAudioStreamControl",
    "VoiceSidecarAudioBinding", "VoiceSidecarAudioControl", "VoiceSidecarPairedConnection",
    "VoiceSidecarPairingBinding", "VoiceSidecarPairingHandshake", "VoiceSidecarPlaybackEpochReady",
    "VoiceSidecarCaptureEpochReady", "VoiceSidecarProfileBinding",
})


PROFILE_SCHEMAS = {
    "C-P": frozenset({"PipecatModularConfig", "PipecatLiveConfig", "PipecatRealtimeConfig"}),
    "C-L": frozenset({"VoiceSessionBootstrap", "VoiceProfileHostMessage", "VoiceProfileSidecarMessage"}),
}


class ContractError(ValueError):
    """Generic rejection that can safely cross the adapter boundary."""


def _pattern(_validator, pattern, value, _schema):
    if isinstance(value, str):
        # Generated JavaScript patterns in these bundles use ASCII digit/word classes and strict end anchors.
        if pattern.endswith("$"):
            pattern = pattern[:-1] + r"\Z"
        if re.search(pattern, value, flags=re.ASCII) is None:
            yield ValidationError("Invalid string pattern.")


PortableValidator = validators.extend(Draft202012Validator, {"pattern": _pattern})


class Contracts:
    def __init__(self, root=ARTIFACTS):
        manifest = json.loads((root / "manifest.json").read_bytes())
        if manifest["formatVersion"] != 1 or manifest["schemaDialect"] != DIALECT:
            raise ContractError("Unsupported contract manifest.")
        records = {entry["name"]: entry for entry in manifest["contracts"]}
        self._bundles = {}
        self._validators = {}
        for name, (digest, byte_digest) in PINS.items():
            entry = records.get(name)
            file = f"{name.lower()}.schemas.json"
            if entry != {"name": name, "version": VERSIONS.get(name, 1), "file": file, "sha256": digest}:
                raise ContractError("Unsupported contract digest or version.")
            raw = (root / file).read_bytes()
            if hashlib.sha256(raw).hexdigest() != byte_digest or manifest["files"][file] != byte_digest:
                raise ContractError("Contract artifact differs from the manifest.")
            bundle = json.loads(raw)
            if bundle["contract"] != name or bundle["version"] != VERSIONS.get(name, 1):
                raise ContractError("Unexpected contract bundle.")
            self._bundles[name] = bundle
        self.audio_limits = self._bundles["C-A"]["limits"]
        self.profile_limits = self._bundles["C-L"]["limits"].get("profile", {})
        self.live_limits = self._bundles["C-L"]["limits"]
        self.history_limits = self._bundles["C-H"]["limits"]

    def validate(self, contract, schema, value, *, version=None):
        allowed = AUDIO_SCHEMAS if contract == "C-A" else PROFILE_SCHEMAS.get(contract, ())
        if version is None:
            version = VERSIONS.get(contract, 1)
        if type(version) is not int or version != VERSIONS.get(contract, 1) or schema not in allowed:
            raise ContractError("Unsupported contract boundary.")
        key = (contract, schema)
        if key not in self._validators:
            entry = self._bundles[contract]["schemas"].get(schema)
            if not entry or entry["input"].get("$schema") != DIALECT:
                raise ContractError("Unsupported contract schema.")
            self._validators[key] = PortableValidator(entry["input"], format_checker=FormatChecker())
        try:
            json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
            self._validators[key].validate(value)
            if contract == "C-A":
                self._audio_semantics(schema, value)
            elif contract == "C-L":
                self._profile_semantics(schema, value)
        except (UnicodeError, ValueError, ValidationError, RecursionError, TypeError):
            raise ContractError("Invalid contract value.") from None
        return value

    def _profile_semantics(self, schema, value):
        def bounded(item, limit):
            if len(json.dumps(item, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()) > limit:
                raise ContractError("Profile value exceeds its byte budget.")

        def history(page):
            items = page["items"]
            if (not items and "nextCursor" in page) or len({item["id"] for item in items}) != len(items):
                raise ContractError("Invalid profile history page.")
            bounded(page, self.history_limits["replyBytes"])

        def checkpoint(value):
            bounded(value["state"], self.live_limits["stateBytes"])
            stack = [(1, value["state"])]
            while stack:
                depth, item = stack.pop()
                if isinstance(item, (dict, list)):
                    if depth > self.live_limits["jsonMaxDepth"] or isinstance(item, dict) and "__proto__" in item:
                        raise ContractError("Invalid checkpoint state.")
                    values = item.values() if isinstance(item, dict) else item
                    stack.extend((depth + 1, child) for child in values)

        if schema == "VoiceSessionBootstrap":
            history(value["historySnapshot"])
            ref = value["session"]["voiceChatRef"]
            if value["historySnapshot"]["chatRef"] != {"type": "voice", **ref}:
                raise ContractError("Bootstrap history has a different owner.")
            if "state" in value:
                checkpoint(value["state"])
                if value["state"]["throughHistorySeq"] > value["historyHeadSeq"]:
                    raise ContractError("Checkpoint exceeds bootstrap history.")
            return
        kind = value["kind"]
        if kind == "historySnapshot":
            history(value["page"])
        elif kind == "historyReply":
            bounded(value["reply"], self.history_limits["replyBytes"])
            if value["reply"]["ok"]:
                history(value["reply"]["result"])
        elif kind == "workReadReply":
            bounded(value["reply"], self.live_limits["controlBytes"])
        elif kind in {"checkpointSnapshot", "flushed"}:
            checkpoint(value["checkpoint"])
        elif kind in {"event", "applied", "microphoneFinal"}:
            bounded(value["event"], self.live_limits["controlBytes"])
            if value["event"]["type"] == "transcriptUpdated":
                if len(value["event"]["payload"]["text"].encode("utf-8")) > self.live_limits["textBytes"]:
                    raise ContractError("Invalid transcript size.")
        elif kind == "caption":
            if len(value["update"]["text"].encode("utf-8")) > 8192:
                raise ContractError("Invalid caption size.")
        elif kind == "debugStep":
            for field in ("tool", "targetName"):
                if len(value["step"].get(field, "").encode("utf-8")) > 256:
                    raise ContractError("Invalid diagnostic field size.")
            if len(value["step"].get("json", "").encode("utf-8")) > 4096:
                raise ContractError("Invalid diagnostic JSON size.")
        elif kind == "input":
            text = value["input"]["text"]
            if len(text.encode("utf-8")) > self.live_limits["textBytes"] or not text.strip(JS_WHITESPACE):
                raise ContractError("Invalid typed input.")
        elif kind == "workAction":
            text = value["action"].get("text")
            if text is not None and (len(text.encode("utf-8")) > self.live_limits["textBytes"] or not text.strip(JS_WHITESPACE)):
                raise ContractError("Invalid work assignment text.")
            bounded(value, self.live_limits["controlBytes"])
        else:
            bounded(value, self.live_limits["controlBytes"])

    def _audio_semantics(self, schema, value):
        if schema in {"VoiceSidecarPairingBinding", "VoiceSidecarPairedConnection"}:
            # Shape has already limited this to a literal loopback URL with an explicit port.
            if urlsplit(value["endpoint"]).port is None:
                raise ContractError("Invalid endpoint.")
        if schema == "VoiceSidecarPairingBinding":
            _lifetime(value, self.audio_limits["pairingLifetimeMs"])
        if schema == "VoiceAudioConnection":
            directions = value["negotiation"]["directions"]
            if ("captureEpoch" in value) != (directions != "playback") or (
                ("playbackEpoch" in value) != (directions != "capture")
            ):
                raise ContractError("Invalid initial epochs.")
        if schema == "VoiceSidecarAudioBinding":
            self._audio_semantics("VoiceSidecarPairedConnection", value["paired"])
            self._audio_semantics("VoiceAudioConnection", value["audio"])
        if schema == "VoiceSidecarProfileBinding":
            self._audio_semantics("VoiceSidecarPairedConnection", value["paired"])
        if schema == "VoiceSidecarAudioControl" and value["kind"] == "bindProfile":
            self._audio_semantics("VoiceSidecarProfileBinding", value["binding"])
        if schema == "VoiceSidecarAudioControl" and value["kind"] == "bindAudio":
            self._audio_semantics("VoiceSidecarAudioBinding", value["binding"])
        if schema == "VoiceAudioHeader" or (schema == "VoiceAudioStreamControl" and value["kind"] in {"captureFinal", "playbackEnd"}):
            _offset(value["sampleOffset"])


def _lifetime(value, maximum):
    if not 0 < value["expiresAtMs"] - value["issuedAtMs"] <= maximum:
        raise ContractError("Invalid capability lifetime.")


def _offset(value):
    if int(value) > 0xFFFFFFFFFFFFFFFF:
        raise ContractError("Sample offset overflows u64.")
