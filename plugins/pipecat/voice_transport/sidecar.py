"""Manually paired loopback echo process. This module has no provider operations."""

import asyncio
import hashlib
import hmac
import json
import logging
import re
import secrets
import time
import uuid
from dataclasses import dataclass
from functools import partial
from http import HTTPStatus

from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed
from websockets.protocol import State

from .bounded_socket import AudioOverflow, BoundedConnection, Credit, require_supported_websocket
from .contracts import ContractError, Contracts
from .framing import advance_cursor, advance_epoch, decode_frame, encode_frame, new_cursor

CLOSE_TIMEOUT_SECONDS = 1


def pairing_proof(settings, code, endpoint, process_start_id, nonce):
    payload = "\n".join((settings["domain"], endpoint, process_start_id, nonce)).encode("utf-8")
    return hmac.new(bytes.fromhex(code), payload, "sha256").hexdigest()


@dataclass
class AudioAdmission:
    audio: dict
    control: ServerConnection
    secret_hash: bytes
    deadline: float
    timer: asyncio.TimerHandle | None = None
    physical: ServerConnection | None = None


@dataclass
class ProfileAdmission:
    binding: dict
    control: ServerConnection
    grant: str | None
    deadline: float
    timer: asyncio.TimerHandle | None = None
    physical: ServerConnection | None = None
    runtime: object | None = None


class EchoSidecar:
    def __init__(self, contracts=None, *, profiles=False):
        self.contracts = contracts or Contracts()
        self.limits = self.contracts.audio_limits
        self.audio_limits = self.limits["sidecarAudio"]
        self.loop = asyncio.get_running_loop()
        self.server = None
        self.control = None
        self.paired = None
        self.code = None
        self.pairing_timer = None
        self.records = {}
        self.pending = {}
        self.used_ids = set()
        self.used_secrets = set()
        self.upgrades = {}
        self.profile_enabled = profiles
        self.profiles = {}

    async def start(self):
        require_supported_websocket()
        logger = logging.getLogger("voice_transport.socket")
        logger.disabled = True
        self.server = await serve(
            self._handle, "127.0.0.1", 0, start_serving=False,
            origins=[None], process_request=self._authorize_upgrade, process_response=self._prove_pairing,
            compression=None,
            server_header=None, max_size=self.limits["firstControlBytes"], max_queue=1,
            write_limit=self.limits["firstControlBytes"], open_timeout=5, close_timeout=CLOSE_TIMEOUT_SECONDS,
            ping_interval=5, ping_timeout=5, logger=logger,
            create_connection=partial(BoundedConnection, contracts=self.contracts),
        )
        self.port = self.server.sockets[0].getsockname()[1]
        self.process_start_id = str(uuid.uuid4())
        self.endpoint = f"ws://127.0.0.1:{self.port}/control"
        self.code = secrets.token_hex(self.limits["grantBytes"])
        issued = time.time_ns() // 1_000_000
        lifetime = self.limits["pairingLifetimeMs"]
        self.pairing = self.validate("VoiceSidecarPairingBinding", {
            "processStartId": self.process_start_id, "endpoint": self.endpoint,
            "issuedAtMs": issued, "expiresAtMs": issued + lifetime,
        })
        self.pairing_deadline = self.loop.time() + lifetime / 1000
        self.pairing_timer = self.loop.call_at(self.pairing_deadline, self._forget_code)
        await self.server.start_serving()
        return {"processStartId": self.process_start_id, "endpoint": self.endpoint, "code": self.code}

    def validate(self, name, value):
        return self.contracts.validate("C-A", name, value)

    def _authorize_upgrade(self, socket, request):
        limit = self.audio_limits["concurrentConnections"]
        allowed = (
            (request.path in {"/control", "/audio"} or self._pending_profile(request.path) is not None)
            and not request.headers.get_all("Origin")
            and request.headers.get_all("Host") == [f"127.0.0.1:{self.port}"]
            and socket.remote_address[0] == socket.local_address[0] == "127.0.0.1"
            and len(self.upgrades) < limit
        )
        if not allowed:
            return socket.respond(HTTPStatus.FORBIDDEN, "Local sidecar upgrade refused.\n")

    def _pairing_current(self):
        wall = time.time_ns() // 1_000_000
        return (self.code is not None and self.loop.time() < self.pairing_deadline
                and self.pairing["issuedAtMs"] <= wall < self.pairing["expiresAtMs"])

    def _pending_profile(self, path):
        if not self.profile_enabled:
            return None
        match = re.fullmatch(r"/profile/([a-f0-9-]{36})", path)
        record = match and self.profiles.get(match[1])
        if (
            record and record.grant is not None and self.loop.time() < record.deadline
            and record.control is self.control and record.control.state is State.OPEN
            and not record.control.transport.is_closing()
        ):
            return record
        return None

    def _prove_pairing(self, _socket, request, response):
        if response.status_code == HTTPStatus.SWITCHING_PROTOCOLS and request.path == "/control" and self._pairing_current():
            settings = self.limits["pairingProof"]
            nonce = request.headers["Sec-WebSocket-Key"]
            response.headers[settings["header"]] = pairing_proof(
                settings, self.code, self.endpoint, self.process_start_id, nonce,
            )
        elif response.status_code == HTTPStatus.SWITCHING_PROTOCOLS:
            record = self._pending_profile(request.path)
            if record is not None:
                profile = self.limits["profile"]
                response.headers[profile["proofHeader"]] = pairing_proof(
                    {"domain": profile["proofDomain"]}, record.grant,
                    f"ws://127.0.0.1:{self.port}{request.path}",
                    self.paired["backendConnectionId"], request.headers["Sec-WebSocket-Key"],
                )

    async def _handle(self, socket):
        if len(self.upgrades) >= self.audio_limits["concurrentConnections"]:
            await socket.close(1008, "Sidecar unavailable.")
            return
        self.upgrades[socket] = self.loop.time() + self.limits["firstControlDeadlineMs"] / 1000
        try:
            if socket.request.path == "/control":
                await self._control(socket)
            elif socket.request.path == "/audio":
                await self._audio(socket)
            else:
                await self._profile(socket)
        except (ConnectionClosed, TimeoutError):
            pass
        except ContractError:
            await socket.close(1008, "Sidecar protocol refused.")
        finally:
            self.upgrades.pop(socket, None)

    async def _first(self, socket, schema):
        deadline = self.upgrades[socket]
        async with asyncio.timeout_at(deadline):
            message = await socket.recv()
        # A second complete message already waiting before the acknowledgement is a pipelined handshake.
        try:
            async with asyncio.timeout(0):
                await socket.recv()
        except TimeoutError:
            pass
        else:
            raise ContractError("Unexpected pre-admission message.")
        if self.loop.time() >= deadline or socket.transport.is_closing():
            raise ContractError("Admission deadline passed.")
        self.upgrades.pop(socket, None)
        socket.release(message)
        return self.validate(schema, self._text(message))

    def _text(self, message):
        if not isinstance(message, str) or len(message.encode("utf-8")) > self.limits["streamControl"]["maxBytes"]:
            raise ContractError("Invalid control message.")
        try:
            return json.loads(message, parse_constant=_invalid_json_number)
        except (ValueError, RecursionError):
            raise ContractError("Invalid control message.") from None

    async def _control(self, socket):
        handshake = await self._first(socket, "VoiceSidecarPairingHandshake")
        if (
            not self._pairing_current() or handshake["processStartId"] != self.process_start_id
            or not hmac.compare_digest(handshake["code"], self.code)
        ):
            raise ContractError("Pairing is unavailable.")
        self._forget_code()
        self.pairing_timer.cancel()
        self.control = socket
        self.paired = self.validate("VoiceSidecarPairedConnection", {
            "processStartId": self.process_start_id,
            "endpoint": self.endpoint,
            "backendConnectionId": str(uuid.uuid4()),
        })
        budget = self._control_credit()
        try:
            socket.admit()
            await self._send(socket, self.paired, lambda: self._require_control(socket))
            async for message in socket:
                socket.release(message)
                self._require_control(socket)
                budget.spend(1)
                command = self.validate("VoiceSidecarAudioControl", self._text(message))
                if command["kind"] == "retireAudio":
                    self._retire(command["connectionId"])
                    continue
                if command["kind"] == "retireProfile":
                    self._retire_profile(command["profileConnectionId"])
                    continue
                binding = command["binding"]
                grant = command["handshake"]["grant"]
                if command["kind"] == "bindProfile":
                    self._bind_profile(socket, binding, grant)
                else:
                    self._bind(socket, binding, grant)
                await self._send(socket, binding, lambda: self._require_control(socket))
        finally:
            self.control = None
            for connection_id in list(self.records):
                self._retire(connection_id)
            for connection_id in list(self.profiles):
                self._retire_profile(connection_id)

    def _require_control(self, socket):
        if self.control is not socket or socket.state is not State.OPEN or socket.transport.is_closing():
            raise ContractError("Paired control is unavailable.")

    def _bind_profile(self, control, binding, grant):
        self._require_control(control)
        connection_id = binding["profileConnectionId"]
        secret_hash = hashlib.sha256(grant.encode("ascii")).digest()
        if (
            not self.profile_enabled or binding["paired"] != self.paired
            or connection_id in self.used_ids or secret_hash in self.used_secrets
            or len(self.used_ids) >= self.audio_limits["identitiesPerProcess"]
            or len(self.profiles) >= self.limits["profile"]["connections"]
            or any(record.binding["session"] == binding["session"] for record in self.profiles.values())
        ):
            raise ContractError("Profile capability refused.")
        deadline = self.loop.time() + self.audio_limits["pendingLifetimeMs"] / 1000
        record = ProfileAdmission(binding, control, grant, deadline)
        self.used_ids.add(connection_id)
        self.used_secrets.add(secret_hash)
        self.profiles[connection_id] = record
        record.timer = self.loop.call_at(deadline, self._retire_profile, connection_id)

    def _retire_profile(self, connection_id):
        record = self.profiles.pop(connection_id, None)
        if record is not None:
            record.timer.cancel()
            record.grant = None
            if record.runtime is not None:
                record.runtime.revoke()
            if record.physical is not None:
                record.physical.transport.abort()

    async def _profile(self, socket):
        record = self._pending_profile(socket.request.path)
        if record is None:
            raise ContractError("Profile capability unavailable.")
        handshake = await self._first(socket, "VoiceAudioHandshake")
        if self._pending_profile(socket.request.path) is not record or not hmac.compare_digest(
            handshake["grant"], record.grant,
        ):
            raise ContractError("Profile capability unavailable.")
        record.grant = None
        record.timer.cancel()
        record.physical = socket
        connection_id = record.binding["profileConnectionId"]

        def current():
            self._require_control(record.control)
            if (
                self.profiles.get(connection_id) is not record or record.physical is not socket
                or socket.state is not State.OPEN or socket.transport.is_closing()
            ):
                raise ContractError("Profile connection retired.")

        from .profile import ProfileSession

        try:
            socket.admit_profile()
            record.runtime = ProfileSession(self, socket, record.binding["session"], current)
            await self._send(socket, record.binding, current)
            await record.runtime.run()
        finally:
            self._retire_profile(connection_id)

    def _bind(self, control, binding, grant):
        self._require_control(control)
        audio = binding["audio"]
        connection_id = audio["connectionId"]
        secret_hash = hashlib.sha256(grant.encode("ascii")).digest()
        if (
            binding["paired"] != self.paired or connection_id in self.used_ids or secret_hash in self.used_secrets
            or len(self.used_ids) >= self.audio_limits["identitiesPerProcess"]
            or len(self.records) >= self.audio_limits["concurrentConnections"]
            or any(record.audio["session"] == audio["session"] for record in self.records.values())
        ):
            raise ContractError("Audio capability refused.")
        deadline = self.loop.time() + self.audio_limits["pendingLifetimeMs"] / 1000
        record = AudioAdmission(audio, control, secret_hash, deadline)
        self.used_ids.add(connection_id)
        self.used_secrets.add(secret_hash)
        self.records[connection_id] = record
        self.pending[secret_hash] = record
        record.timer = self.loop.call_at(deadline, self._expire, connection_id, record)

    def _expire(self, connection_id, record):
        if self.records.get(connection_id) is record and record.physical is None:
            self._retire(connection_id)

    def _retire(self, connection_id):
        record = self.records.pop(connection_id, None)
        if record is not None:
            self.pending.pop(record.secret_hash, None)
            record.timer.cancel()
            if record.physical is not None:
                record.physical.transport.abort()

    async def _audio(self, socket):
        handshake = await self._first(socket, "VoiceAudioHandshake")
        secret_hash = hashlib.sha256(handshake["grant"].encode("ascii")).digest()
        record = self.pending.get(secret_hash)
        if record is None or self.loop.time() >= record.deadline:
            raise ContractError("Audio capability unavailable.")
        self._require_control(record.control)
        del self.pending[secret_hash]
        record.timer.cancel()
        record.physical = socket
        connection_id = record.audio["connectionId"]

        def current():
            self._require_control(record.control)
            if self.records.get(connection_id) is not record or record.physical is not socket:
                raise ContractError("Audio connection retired.")
            if socket.state is not State.OPEN or socket.transport.is_closing():
                raise ContractError("Audio connection closed.")

        try:
            socket.admit(capture="captureEpoch" in record.audio)
            if self.profile_enabled:
                runtime = next((
                    profile.runtime for profile in self.profiles.values()
                    if profile.binding["session"] == record.audio["session"]
                ), None)
                if runtime is None or not runtime.ready:
                    raise ContractError("Profile session unavailable.")
                await self._send(socket, record.audio, current)
                await runtime.run_audio(socket, record.audio, current)
            else:
                await self._send(socket, record.audio, current)
                await self._echo(socket, record.audio, current)
        finally:
            if self.records.get(connection_id) is record:
                self._retire(connection_id)

    async def _echo(self, socket, audio, current):
        capture = new_cursor("capture") if "captureEpoch" in audio else None
        playback = new_cursor("playback") if "playbackEpoch" in audio else None
        final = None
        control_credit = self._control_credit()
        rate = self.limits["ratePerDirection"]
        samples = Credit(rate["sampleBurst"], rate["samplesPerSecond"], self.loop.time)
        wire_bytes = Credit(rate["wireByteBurst"], rate["wireBytesPerSecond"], self.loop.time)
        def stream_current():
            current()
            socket.check_audio()

        async def consume(message):
            nonlocal capture, playback, final
            try:
                current()
                if isinstance(message, bytes):
                    header, pcm = decode_frame(self.contracts, message)
                    if capture is None or header["direction"] != "capture":
                        raise ContractError("Capture is not negotiated for this physical sender.")
                    samples.spend(header["sampleCount"])
                    wire_bytes.spend(len(message))
                    capture = advance_cursor(self.contracts, capture, header, final)
                    final = None
                    if playback is not None:
                        echoed = {**playback, "framingVersion": header["framingVersion"], "sampleCount": header["sampleCount"]}
                        playback = advance_cursor(self.contracts, playback, echoed)
                        await self._send(socket, encode_frame(self.contracts, echoed, pcm), stream_current)
                        if playback is None:
                            return True
                    return capture is None

                control_credit.spend(1)
                command = self.validate("VoiceAudioStreamControl", self._text(message))
                kind = command["kind"]
                if kind == "captureFinal":
                    if capture is None or capture.get("closed") or final is not None or any(
                        command[key] != capture[key] for key in ("sequence", "sampleOffset", "streamEpoch")
                    ):
                        raise ContractError("Unexpected capture remainder.")
                    final = command
                elif kind == "audioDiscontinuity":
                    cursor = capture if command["direction"] == "capture" else playback
                    if cursor is None or command["streamEpoch"] != cursor["streamEpoch"]:
                        raise ContractError("Stale audio discontinuity.")
                    return True
                elif kind == "advanceEpoch" and command["direction"] == "capture" and capture is not None and final is None:
                    next_capture = advance_epoch(self.contracts, capture, command)
                    ready = self.validate("VoiceSidecarCaptureEpochReady", {
                        "kind": "captureEpochReady", "streamEpoch": next_capture["streamEpoch"],
                    })
                    stream_current()
                    # After this write starts, an overflow report must follow the ready.
                    # An uncertain send has no trustworthy epoch and retires the connection.
                    try:
                        await self._send(socket, ready, current)
                    except TimeoutError as error:
                        raise ContractError("Capture ready did not drain.") from error
                    capture = next_capture
                elif kind == "advanceEpoch" and command["direction"] == "playback" and playback is not None:
                    playback = advance_epoch(self.contracts, playback, command)
                    ready = self.validate("VoiceSidecarPlaybackEpochReady", {
                        "kind": "playbackEpochReady", "streamEpoch": playback["streamEpoch"],
                    })
                    await self._send(socket, ready, stream_current)
                else:
                    raise ContractError("Unexpected audio epoch.")
                return False
            finally:
                socket.release(message)

        try:
            async for message in socket:
                if socket.overflowed:
                    socket.release(message)
                    break
                if await consume(message):
                    return
                if socket.overflowed:
                    break
        except (AudioOverflow, TimeoutError):
            if not socket.overflowed:
                raise
        if not socket.overflowed:
            return

        report = self.validate("VoiceAudioStreamControl", {
            "kind": "audioDiscontinuity", "direction": "capture",
            "streamEpoch": capture["streamEpoch"], "code": "AUDIO_DISCONTINUITY",
        })
        await self._send(socket, report, current)
        # Give the backend a bounded chance to receive the report before retiring.
        try:
            async with asyncio.timeout(CLOSE_TIMEOUT_SECONDS):
                await socket.wait_closed()
        except TimeoutError:
            pass

    def _control_credit(self):
        limits = self.limits["streamControl"]
        return Credit(limits["messageBurst"], limits["messagesPerSecond"], self.loop.time)

    async def _send(self, socket, message, current):
        current()
        if not isinstance(message, bytes):
            message = json.dumps(message, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
        async with asyncio.timeout(1):
            await socket.send(message)
            while socket.transport.get_write_buffer_size():
                current()
                await asyncio.sleep(0.001)
        current()

    async def close(self):
        self._forget_code()
        if self.server is not None:
            if self.pairing_timer is not None:
                self.pairing_timer.cancel()
            self.server.close()
            await self.server.wait_closed()

    def _forget_code(self):
        self.code = None


def _invalid_json_number(_number):
    raise ContractError("Invalid JSON number.")
