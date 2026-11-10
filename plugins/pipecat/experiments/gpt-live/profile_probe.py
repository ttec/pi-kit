"""Offline GPT-Live profile probes for the pinned Pipecat release.

These helpers deliberately have no credential loader or real network entry point.
"""

import asyncio
from collections import deque
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import re
from struct import Struct
from threading import Lock
from unittest.mock import patch
from uuid import uuid4

from jsonschema import Draft202012Validator, FormatChecker, ValidationError
from pipecat.frames.frames import LLMMessagesAppendFrame
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.services.openai.live import llm as live_module
from pipecat.services.openai.live.llm import ClientDelegation, OpenAILiveLLMService
from websockets.asyncio.client import connect as websocket_connect


ARTIFACTS = Path(__file__).resolve().parents[4] / "doc/voice/contracts/v1"
PINS = {
    "C-P": "764de049d93e0bbfb1702afd398ad8f7ed68852175e5a53c96ab07bb807922c8",
    "C-L": "6f49b3647d048e510f30f36d5e0fd0112dd43bd78074e106a0ac46d714514cab",
    "C-A": "ab8de5d88f07c2d1c3a9e62db9bd777625cd4ac73c9ca0031a20dccf9dedd57c",
    "C-H": "8605fdd12bf3f82221fd0cb51805e5aabc2de10c1f3a3815f61c3c287e4708f3",
}
FIXED = {
    "model": "gpt-live-1",
    "delegation": "client",
    "backend": "offline-probe",
    "credentialSlot": "live",
}
VOICE_LANGUAGE = {"marin": "English", "nuri": "German"}
ECMASCRIPT_SPACE = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
HEADER = Struct("<4sBBHIIIQ")
LOOPBACK_HOST = "127.0.0.1"
DUMMY_KEY = "offline-probe"
LIVE_CONNECT_SCOPE = Lock()


class Rejected(Exception):
    """A probe boundary refused an input or cannot establish safe continuation."""


def compact(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def check_json(value, max_bytes):
    # Check container depth before asking a recursive schema validator to walk it.
    def check_tree(node, depth, parents):
        if not isinstance(node, (dict, list)):
            return
        if depth > 64 or id(node) in parents:
            raise Rejected("INVALID_ARGUMENT")
        if isinstance(node, dict) and any(not isinstance(key, str) or key == "__proto__" for key in node):
            raise Rejected("INVALID_ARGUMENT")
        children = node.values() if isinstance(node, dict) else node
        for child in children:
            check_tree(child, depth + 1, parents | {id(node)})

    check_tree(value, 1, set())
    try:
        if len(compact(value)) > max_bytes:
            raise Rejected("INVALID_ARGUMENT")
    except (ValueError, TypeError):
        raise Rejected("INVALID_ARGUMENT") from None


class Contracts:
    def __init__(self):
        manifest = json.loads((ARTIFACTS / "manifest.json").read_bytes())
        fixtures_bytes = (ARTIFACTS / "fixtures.json").read_bytes()
        fixtures = json.loads(fixtures_bytes)
        self.fixtures = {fixture["name"]: fixture for fixture in fixtures}
        self.catalogs = {}
        self.validators = {}
        for contract, pinned in PINS.items():
            file_name = f"{contract.lower()}.schemas.json"
            catalog_bytes = (ARTIFACTS / file_name).read_bytes()
            vectors = [fixture for fixture in fixtures if fixture["contract"] == contract]
            if sha256(catalog_bytes + b"\n" + compact(vectors)).hexdigest() != pinned:
                raise Rejected("CONTRACT_DRIFT")
            self.catalogs[contract] = json.loads(catalog_bytes)
        if sha256(fixtures_bytes).hexdigest() != manifest["files"]["fixtures.json"]:
            raise Rejected("CONTRACT_DRIFT")

    def validate(self, contract, name, value, direction="input"):
        key = contract, name, direction
        if key not in self.validators:
            schema = self.catalogs[contract]["schemas"][name][direction]
            self.validators[key] = Draft202012Validator(schema, format_checker=FormatChecker())
        try:
            self.validators[key].validate(value)
        except ValidationError:
            raise Rejected("INVALID_ARGUMENT") from None

    def fixture(self, name):
        return deepcopy(self.fixtures[name]["input"])


def selected_config(contracts, snapshot):
    check_json(snapshot, 131072)
    contracts.validate("C-P", "VoicePluginConfigSnapshot", snapshot)
    if (
        snapshot["pluginId"] != "pipecat"
        or snapshot["profileId"] != "gpt-live"
        or snapshot["configSchemaVersion"] != 1
        or snapshot["fixedConfig"] != FIXED
    ):
        raise Rejected("UNSUPPORTED_OPTION")
    mutable = snapshot["mutableConfig"]
    voice, language = mutable.get("voice"), mutable.get("language")
    if set(mutable) != {"voice", "language"} or not isinstance(voice, str):
        raise Rejected("UNSUPPORTED_OPTION")
    if voice not in VOICE_LANGUAGE or VOICE_LANGUAGE[voice] != language:
        raise Rejected("UNSUPPORTED_OPTION")
    return voice, language


def loopback_port(endpoint):
    if not isinstance(endpoint, str):
        raise Rejected("OFFLINE_ENDPOINT_REQUIRED")
    match = re.fullmatch(r"ws://127[.]0[.]0[.]1:([1-9][0-9]{0,4})", endpoint)
    if match is None or int(match[1]) > 65535:
        raise Rejected("OFFLINE_ENDPOINT_REQUIRED")
    return int(match[1])


def connect_loopback(*, uri, additional_headers):
    port = loopback_port(uri)
    if additional_headers != {"Authorization": f"Bearer {DUMMY_KEY}"}:
        raise Rejected("OFFLINE_HEADERS_REQUIRED")
    # websockets 17.4 rejects cross-origin redirects when host or port is
    # explicitly set. Disabling proxy discovery also rules out a local tunnel.
    return websocket_connect(
        uri, additional_headers=additional_headers, proxy=None, host=LOOPBACK_HOST, port=port,
    )


class OfflineLiveService(OpenAILiveLLMService):
    """Run the locked native lifecycle through a harness-only transport hook."""

    async def _connect(self):
        # Pipecat 1.15.0 resolves this connector at module scope after an
        # await. Serialize replacement to prevent an overlapping probe from
        # restoring the original connector before the call.
        if not LIVE_CONNECT_SCOPE.acquire(blocking=False):
            raise Rejected("OFFLINE_CONNECT_BUSY")
        try:
            with patch.object(live_module, "websocket_connect", connect_loopback):
                await super()._connect()
        finally:
            LIVE_CONNECT_SCOPE.release()


def make_live(contracts, snapshot, *, endpoint, backend=FIXED["backend"]):
    loopback_port(endpoint)
    voice, language = selected_config(contracts, snapshot)
    return OfflineLiveService(
        api_key=DUMMY_KEY,
        base_url=endpoint,
        settings=OpenAILiveLLMService.Settings(
            model=FIXED["model"],
            voice=voice,
            system_instruction=f"Use {language} for the conversation.",
            store=False,
        ),
        delegation=ClientDelegation(backend=backend),
    )


class ExactWorkerIngress:
    """Exercise the public worker queue and actual context aggregation at idle."""

    def __init__(self, worker):
        self.worker = worker
        self.observed = None
        self.pending = None
        self.lock = asyncio.Lock()

        @worker.user_aggregator.event_handler("on_after_process_frame")
        async def observe(_aggregator, frame):
            if frame is self.pending and not self.observed.done():
                self.observed.set_result(frame.messages[0] is worker.context.messages[-1])

    async def apply(self, text):
        async with self.lock:
            if self.worker.working:
                raise Rejected("APPLICATION_UNKNOWN")
            frame = LLMMessagesAppendFrame(messages=[{"role": "user", "content": text}], run_llm=True)
            self.observed = asyncio.get_running_loop().create_future()
            self.pending = frame
            try:
                await self.worker.queue_frame(frame)
                async with asyncio.timeout(3):
                    if not await self.observed:
                        raise Rejected("APPLICATION_UNKNOWN")
            except TimeoutError:
                raise Rejected("APPLICATION_UNKNOWN") from None
            finally:
                self.pending = None


class SessionLedger:
    """Local exercise of admitted C-L state, separate from provider conversation state."""

    def __init__(self, contracts, session, state=None):
        self.contracts = contracts
        self.session = deepcopy(session)
        self.open = True
        self.inputs = {}
        self.messages = {}
        self.message_inputs = {}
        self.operations = {}
        self.output_seq = 0
        self.input_seq = 0
        if state is not None:
            self._restore(deepcopy(state))

    def _restore(self, checkpoint):
        try:
            check_json(checkpoint, 4194304)
            self.contracts.validate("C-L", "VoiceCheckpoint", checkpoint)
            if (
                checkpoint["pluginId"] != "pipecat"
                or checkpoint["fixedConfigHash"] != fixed_hash()
                or checkpoint["formatVersion"] != 1
            ):
                raise Rejected("STATE_INCOMPATIBLE")
            saved = checkpoint["state"]
            if (
                set(saved) != {"voiceChatRef", "inputs", "messages", "operations"}
                or saved["voiceChatRef"] != self.session["voiceChatRef"]
                or any(not isinstance(saved[key], dict) for key in ("inputs", "messages", "operations"))
            ):
                raise Rejected("STATE_INCOMPATIBLE")
            message_inputs, expected_messages = self._restore_input_links(saved["inputs"])
            if json.dumps(saved["messages"], sort_keys=True) != json.dumps(expected_messages, sort_keys=True):
                raise Rejected("STATE_INCOMPATIBLE")
            for delegation_id, operation in saved["operations"].items():
                if (
                    not isinstance(delegation_id, str) or not delegation_id
                    or not isinstance(operation, dict)
                    or set(operation) != {"callId", "status", "inputMessageIds"}
                    or not isinstance(operation["callId"], str)
                    or not FormatChecker().conforms(operation["callId"], "uuid")
                    or operation["status"] != "readReplied"
                ):
                    raise Rejected("STATE_INCOMPATIBLE")
                ids = operation["inputMessageIds"]
                if (
                    not isinstance(ids, list)
                    or any(not isinstance(item, str) or item not in expected_messages for item in ids)
                    or len(set(ids)) != len(ids)
                ):
                    raise Rejected("STATE_INCOMPATIBLE")
        except Rejected:
            raise Rejected("STATE_INCOMPATIBLE") from None
        self.inputs = saved["inputs"]
        self.messages = saved["messages"]
        self.operations = saved["operations"]
        self.message_inputs = message_inputs

    def _restore_input_links(self, inputs):
        message_inputs = {}
        applied_messages = {}
        for input_id, record in inputs.items():
            if (
                not isinstance(record, dict) or set(record) != {"payload", "applied"}
                or type(record["applied"]) is not bool
            ):
                raise Rejected("STATE_INCOMPATIBLE")
            payload = record["payload"]
            self._validate_text_event({
                "v": 1, "eventId": str(uuid4()), "session": self.session, "seq": 1,
                "type": "textAccepted", "payload": payload,
            })
            message_id = payload["messageId"]
            if payload["inputId"] != input_id or message_id in message_inputs:
                raise Rejected("STATE_INCOMPATIBLE")
            message_inputs[message_id] = input_id
            if record["applied"]:
                applied_messages[message_id] = self._message(payload)
        return message_inputs, applied_messages

    @staticmethod
    def _message(payload):
        return {"role": "user", "text": payload["text"], "historySeq": payload["historySeq"]}

    def _validate_text_event(self, event):
        check_json(event, 131072)
        self.contracts.validate("C-L", "VoiceHostSessionEvent", event)
        if event["type"] != "textAccepted":
            raise Rejected("UNSUPPORTED_OPTION")
        text = event["payload"]["text"]
        if not text.strip(ECMASCRIPT_SPACE) or len(text.encode()) > 65536:
            raise Rejected("INVALID_ARGUMENT")

    def require_current(self, session):
        if not self.open or session != self.session:
            raise Rejected("SESSION_STALE")

    async def accept_text(self, event, apply):
        self._validate_text_event(event)
        session = deepcopy(event["session"])
        self.require_current(session)
        payload = deepcopy(event["payload"])
        text = payload["text"]
        if event["seq"] != self.input_seq + 1:
            raise Rejected("SESSION_STALE")
        self.input_seq += 1
        existing = self.inputs.get(payload["inputId"])
        if existing is not None:
            if existing["payload"] != payload:
                raise Rejected("ID_CONFLICT")
            if not existing["applied"]:
                raise Rejected("APPLICATION_UNKNOWN")
            return ()
        if payload["messageId"] in self.message_inputs:
            raise Rejected("ID_CONFLICT")

        # Reserve before awaiting. Lost or late acknowledgment leaves the
        # input unknown and a transport retry cannot start a second request.
        record = {"payload": payload, "applied": False}
        self.inputs[payload["inputId"]] = record
        self.message_inputs[payload["messageId"]] = payload["inputId"]
        await apply(text)
        self.require_current(session)
        record["applied"] = True
        self.messages[payload["messageId"]] = self._message(payload)
        return (
            self.emit("inputApplied", {key: payload[key] for key in ("inputId", "messageId")}),
            self.emit("transcriptUpdated", {
                "utteranceId": str(uuid4()), "revision": 1, "role": "user", "text": text,
                "phase": "final", "inputId": payload["inputId"],
            }),
        )

    def emit(self, event_type, payload):
        event = {
            "v": 1, "eventId": str(uuid4()), "session": self.session, "seq": self.output_seq + 1,
            "type": event_type, "payload": payload,
        }
        check_json(event, 131072)
        self.contracts.validate("C-L", "VoicePluginSessionEvent", event, "output")
        self.output_seq += 1
        return deepcopy(event)

    def state(self):
        return deepcopy({
            "voiceChatRef": self.session["voiceChatRef"],
            "inputs": self.inputs,
            "messages": self.messages,
            "operations": self.operations,
        })

    def seed_context(self):
        messages = sorted(self.messages.values(), key=lambda item: item["historySeq"])
        # Fixture seeding is intentionally smaller than the provider limit.
        # A real integration needs a checked tokenizer or an explicit summary policy.
        if len(messages) > 128 or sum(len(item["text"].encode()) for item in messages) > 4096:
            raise Rejected("STATE_INCOMPATIBLE")
        return LLMContext([{"role": item["role"], "content": item["text"]} for item in messages])

    def close(self):
        self.open = False


def fixed_hash():
    return sha256(json.dumps(FIXED, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

def decode_audio(contracts, packet):
    if not HEADER.size <= len(packet) <= contracts.catalogs["C-A"]["limits"]["maxFrameBytes"]:
        raise Rejected("INVALID_ARGUMENT")
    magic, framing, direction, reserved, seq, epoch, count, offset = HEADER.unpack_from(packet)
    if magic != b"PKAU" or reserved != 0 or len(packet) != HEADER.size + 2 * count:
        raise Rejected("INVALID_ARGUMENT")
    header = {
        "framingVersion": framing, "direction": {1: "capture", 2: "playback"}.get(direction),
        "sequence": seq, "streamEpoch": epoch, "sampleCount": count, "sampleOffset": str(offset),
    }
    contracts.validate("C-A", "VoiceAudioHeader", header)
    return header, packet[HEADER.size:]


class PlaybackProbe:
    """A bounded sidecar playback queue under host-assigned C-A epochs."""

    def __init__(self, contracts):
        self.contracts = contracts
        self.stream_epoch = 0
        self.sequence = 0
        self.offset = 0
        self.samples_queued = 0
        self.queue = deque()
        self.provider_source = None

    def enqueue(self, source, production_epoch, pcm):
        if self.provider_source is None or source is not self.provider_source or production_epoch != self.stream_epoch:
            return False
        if len(pcm) % 2 or not pcm:
            raise Rejected("INVALID_ARGUMENT")
        sample_count = len(pcm) // 2
        if self.samples_queued + sample_count > 4800:
            self.queue.clear()
            self.samples_queued = 0
            self.provider_source = None
            raise Rejected("AUDIO_DISCONTINUITY")
        for start in range(0, len(pcm), 4800):
            self.queue.append(pcm[start:start + 4800])
        self.samples_queued += sample_count
        return True

    def drain_one(self):
        if not self.queue:
            return None
        pcm = self.queue[0]
        count = len(pcm) // 2
        header = {
            "framingVersion": 1, "direction": "playback", "sequence": self.sequence,
            "streamEpoch": self.stream_epoch, "sampleOffset": str(self.offset), "sampleCount": count,
        }
        self.contracts.validate("C-A", "VoiceAudioHeader", header, "output")
        if self.offset + count - 1 > 0xffffffffffffffff:
            raise Rejected("AUDIO_DISCONTINUITY")
        wire = HEADER.pack(b"PKAU", 1, 2, 0, self.sequence, self.stream_epoch, count, self.offset)
        self.queue.popleft()
        self.samples_queued -= count
        self.sequence += 1
        self.offset += count
        return wire + pcm

    def advance(self, trusted_host_control):
        self.contracts.validate("C-A", "VoiceAudioStreamControl", trusted_host_control)
        next_epoch = self.stream_epoch + 1
        if trusted_host_control != {
            "kind": "advanceEpoch", "direction": "playback", "streamEpoch": next_epoch,
        }:
            raise Rejected("INVALID_ARGUMENT")
        self.queue.clear()
        self.samples_queued = 0
        self.stream_epoch = next_epoch
        self.offset = 0
        # The primary Live stream cannot prove an old/new output boundary.
        # A locally assigned epoch must not relabel subsequent old provider audio.
        self.provider_source = None


class FragmentProbe:
    """Record raw event provenance. Group closure is a local display decision."""

    def __init__(self, ledger):
        self.ledger = ledger
        self.received = []
        self.pending = {}
        self.closed_through = {}
        self.provider_ids = set()

    def receive(self, session, event):
        self.ledger.require_current(session)
        if event.event_id is not None:
            if event.event_id in self.provider_ids:
                raise Rejected("ID_CONFLICT")
            self.provider_ids.add(event.event_id)
        fragment = {
            "providerEventId": event.event_id, "role": event.role, "text": event.delta,
            "startMs": event.start_ms, "endMs": event.end_ms,
        }
        self.received.append(fragment)
        if event.role in self.closed_through and (
            fragment["startMs"] is None or fragment["startMs"] < self.closed_through[event.role]
        ):
            return None
        group = self.pending.setdefault(event.role, {"utteranceId": str(uuid4()), "fragments": []})
        group["fragments"].append(fragment)
        return self._update(event.role, group, "partial")

    def close_group(self, role):
        if role not in self.pending:
            return None
        group = self.pending.pop(role)
        end_times = [part["endMs"] for part in group["fragments"] if part["endMs"] is not None]
        self.closed_through[role] = max(end_times, default=self.closed_through.get(role, 0))
        return self._update(role, group, "final")

    def _update(self, role, group, phase):
        fragments = group["fragments"]
        return self.ledger.emit("transcriptUpdated", {
            "utteranceId": group["utteranceId"],
            "revision": len(fragments) + (phase == "final"),
            "role": role,
            "text": "".join(part["text"] for part in fragments),
            "phase": phase,
        })


def delegation_read_context(ledger, session, provider_delegation, fragments, call, reply):
    """Validate a synthetic read; the real host remains the permission authority."""
    ledger.require_current(session)
    if provider_delegation.target != "client" or call.get("op") != "getChatHistory":
        raise Rejected("UNSUPPORTED_OPTION")
    contracts = ledger.contracts
    for name, value in (("GetChatHistoryCall", call), ("GetChatHistoryReply", reply)):
        check_json(value, 131072 if name.endswith("Call") else 1048576)
        contracts.validate("C-H", name, value)
    if reply["callId"] != call["callId"]:
        raise Rejected("ID_CONFLICT")
    key = provider_delegation.id
    if key in ledger.operations:
        raise Rejected("ID_CONFLICT")
    context = {
        "delegationId": key,
        "callId": call["callId"],
        "inputs": [item["payload"]["messageId"] for item in ledger.inputs.values() if item["applied"]],
        "fragments": deepcopy(fragments),
        "result": deepcopy(reply),
    }
    ledger.operations[key] = {
        "callId": call["callId"], "status": "readReplied", "inputMessageIds": list(context["inputs"]),
    }
    return context
