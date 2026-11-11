import asyncio
import json
import secrets
import unittest
import uuid
from contextlib import AsyncExitStack
from types import SimpleNamespace
from unittest.mock import Mock, patch

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.frames import Frame, Opcode

from voice_transport.bounded_socket import BoundedTransport
from voice_transport.contracts import Contracts
from voice_transport.framing import decode_frame, encode_frame
from voice_transport.profile import ProfileAudio, ProfileSession
from voice_transport.sidecar import EchoSidecar, pairing_proof


def identity():
    return str(uuid.uuid4())


class PlaybackPacingTests(unittest.IsolatedAsyncioTestCase):
    async def test_timer_overshoot_does_not_accumulate_across_playback_packets(self):
        contracts = Contracts()
        now = 1.0
        sent = []

        async def sleep(delay):
            nonlocal now
            if delay > 0:
                now += delay + 0.012

        async def send(_socket, _frame, check):
            check()
            sent.append(now)

        sidecar = SimpleNamespace(
            limits=contracts.audio_limits, loop=SimpleNamespace(time=lambda: now),
            _control_credit=Mock(), _send=send,
        )
        profile = SimpleNamespace(sidecar=sidecar, contracts=contracts, current=Mock())
        lane = ProfileAudio(profile, Mock(), {"playbackEpoch": 0}, Mock())
        samples = contracts.audio_limits["ratePerDirection"]["samplesPerSecond"] // 50
        with patch("voice_transport.profile.asyncio.sleep", sleep):
            for _ in range(25):
                await lane.play(bytes(samples * 2))

        self.assertEqual(len(sent), 25)
        self.assertAlmostEqual(sent[-1] - sent[0], 24 * 0.020 + 0.012)


class NativeWriteTests(unittest.TestCase):
    def test_pending_wire_limit_and_retired_write_latch(self):
        class Raw:
            pending = 8189
            aborted = False
            writes = []

            def is_closing(self):
                return False  # The wrapper must remain fenced before a deferred close notification.

            def get_write_buffer_size(self):
                return self.pending

            def write(self, data):
                self.writes.append(data)
                self.pending += len(data)

            def abort(self):
                self.aborted = True

        raw = Raw()
        wrapped = BoundedTransport(raw, Contracts().audio_limits["nativeControl"], lambda: 0)
        pong = Frame(Opcode.PONG, b"x").serialize(mask=False)
        wrapped.write(pong)
        self.assertEqual(raw.pending, 8192)
        self.assertFalse(raw.aborted)
        wrapped.write(pong)
        self.assertTrue(raw.aborted)
        raw.pending = 0
        wrapped.write(pong)
        self.assertEqual(raw.writes, [pong])


class SidecarTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.sidecar = EchoSidecar()
        self.bundle = await self.sidecar.start()
        self.addAsyncCleanup(self.sidecar.close)
        self.stack = AsyncExitStack()
        self.addAsyncCleanup(self.stack.aclose)
        self.audio_endpoint = self.bundle["endpoint"].replace("/control", "/audio")

    async def connect(self, endpoint, **options):
        return await self.stack.enter_async_context(connect(endpoint, proxy=None, close_timeout=1, **options))

    async def pairing(self):
        socket = await self.connect(self.bundle["endpoint"])
        await socket.send(json.dumps(self.pairing_message()))
        paired = json.loads(await self.receive(socket))
        self.assertEqual(paired["processStartId"], self.bundle["processStartId"])
        self.assertEqual(paired["endpoint"], self.bundle["endpoint"])
        return socket, paired

    def pairing_message(self):
        return {
            "kind": "redeemPairingCode",
            "processStartId": self.bundle["processStartId"],
            "code": self.bundle["code"],
        }

    async def bind(self, control, paired, session=None, connection_id=None):
        audio = {
            "connectionId": connection_id or identity(),
            "session": session or {
                "voiceChatRef": {"instanceId": identity(), "voiceChatId": identity()},
                "sessionId": identity(), "generation": 1,
            },
            "negotiation": {
                "format": {"formatVersion": 1, "codec": "pcm16le", "sampleRateHz": 24000, "channels": 1,
                           "captureBlockSamples": 480, "playbackMaxSamples": 2400},
                "directions": "duplex", "framingVersion": 1,
            },
            "captureEpoch": 0, "playbackEpoch": 0,
        }
        command = {
            "kind": "bindAudio", "binding": {"paired": paired, "audio": audio},
            "handshake": {"kind": "redeemAudioGrant", "grant": secrets.token_hex(32)},
        }
        await control.send(json.dumps(command))
        self.assertEqual(json.loads(await self.receive(control)), command["binding"])
        return command

    async def redeem(self, command):
        socket = await self.connect(self.audio_endpoint)
        await socket.send(json.dumps(command["handshake"]))
        return socket

    async def receive(self, socket):
        return await asyncio.wait_for(socket.recv(), 2)

    async def refuses(self, socket):
        with self.assertRaises(ConnectionClosed):
            await self.receive(socket)

    async def test_refuses_origins_aliases_bad_first_messages_and_unpaired_audio(self):
        for origin in ("null", "app://pi-kit", "http://127.0.0.1"):
            with self.subTest(origin=origin), self.assertRaises(InvalidStatus):
                await self.connect(self.bundle["endpoint"], origin=origin)
        with self.assertRaises(InvalidStatus):
            await self.connect(self.bundle["endpoint"] + "?code=refused")
        for malformed, text in (("é" * 2049, None), (b"\xc0\x80", True), (b"{}", False)):
            socket = await self.connect(self.bundle["endpoint"])
            await socket.send(malformed, text=text)
            await self.refuses(socket)
        audio = await self.connect(self.audio_endpoint)
        await audio.send(json.dumps({"kind": "redeemAudioGrant", "grant": secrets.token_hex(32)}))
        await self.refuses(audio)
        await self.pairing()

    async def test_pairing_is_one_use_and_expires_at_its_own_deadline(self):
        sockets = [await self.connect(self.bundle["endpoint"]) for _ in range(2)]
        settings = self.sidecar.limits["pairingProof"]
        observed = [socket.response.headers[settings["header"]] for socket in sockets]
        self.assertNotEqual(observed[0], observed[1])
        for socket, proof in zip(sockets, observed, strict=True):
            self.assertEqual(proof, pairing_proof(
                settings, self.bundle["code"], self.bundle["endpoint"], self.bundle["processStartId"],
                socket.request.headers["Sec-WebSocket-Key"],
            ))
        await asyncio.gather(*(socket.send(json.dumps(self.pairing_message())) for socket in sockets))
        outcomes = await asyncio.gather(*(self.receive(socket) for socket in sockets), return_exceptions=True)
        self.assertEqual(sum(isinstance(outcome, str) for outcome in outcomes), 1)
        self.assertEqual(sum(isinstance(outcome, ConnectionClosed) for outcome in outcomes), 1)
        consumed = await self.connect(self.bundle["endpoint"])
        self.assertNotIn(settings["header"], consumed.response.headers)
        await self.sidecar.close()

        expired = EchoSidecar()
        self.addAsyncCleanup(expired.close)
        bundle = await expired.start()
        expired.pairing_deadline = expired.loop.time()
        client = await self.connect(bundle["endpoint"])
        self.assertNotIn(settings["header"], client.response.headers)
        await client.send(json.dumps({"kind": "redeemPairingCode", "processStartId": bundle["processStartId"],
                                      "code": bundle["code"]}))
        await self.refuses(client)

    async def test_audio_replay_expiry_and_exact_retirement_preserve_another_connection(self):
        control, paired = await self.pairing()
        first = await self.bind(control, paired)
        a = await self.redeem(first)
        self.assertEqual(json.loads(await self.receive(a)), first["binding"]["audio"])
        await self.refuses(await self.redeem(first))

        second = await self.bind(control, paired)
        b = await self.redeem(second)
        self.assertEqual(json.loads(await self.receive(b)), second["binding"]["audio"])
        retire = {"kind": "retireAudio", "connectionId": first["binding"]["audio"]["connectionId"]}
        await control.send(json.dumps(retire))
        await control.send(json.dumps(retire))
        await self.refuses(a)

        pending = await self.bind(control, paired)
        record = self.sidecar.records[pending["binding"]["audio"]["connectionId"]]
        record.deadline = self.sidecar.loop.time()
        await self.refuses(await self.redeem(pending))

        # A real echo on B shows retirement of A didn't clear another bound physical connection.
        pcm = bytes(960)
        header = {"direction": "capture", "sequence": 0, "streamEpoch": 0, "framingVersion": 1,
                  "sampleCount": 480, "sampleOffset": "0"}
        await b.send(encode_frame(self.sidecar.contracts, header, pcm))
        echoed, returned = decode_frame(self.sidecar.contracts, await self.receive(b))
        self.assertEqual(echoed, {**header, "direction": "playback"})
        self.assertEqual(returned, pcm)

        active_pending = await self.bind(control, paired)
        await control.close()
        await self.refuses(b)
        await self.refuses(await self.redeem(active_pending))

    async def test_duplicate_binding_cannot_revive_retired_identity(self):
        control, paired = await self.pairing()
        command = await self.bind(control, paired)
        await control.send(json.dumps({"kind": "retireAudio", "connectionId": command["binding"]["audio"]["connectionId"]}))
        await control.send(json.dumps(command))
        await self.refuses(control)
        await self.refuses(await self.redeem(command))

    async def test_playback_barrier_follows_old_audio_and_capture_final_is_ordered(self):
        control, paired = await self.pairing()
        command = await self.bind(control, paired)
        audio = await self.redeem(command)
        await self.receive(audio)
        header = {"direction": "capture", "sequence": 0, "streamEpoch": 0, "framingVersion": 1,
                  "sampleCount": 480, "sampleOffset": "0"}
        await audio.send(encode_frame(self.sidecar.contracts, header, bytes(960)))
        await audio.send(json.dumps({"kind": "advanceEpoch", "direction": "playback", "streamEpoch": 1}))
        old, _ = decode_frame(self.sidecar.contracts, await self.receive(audio))
        self.assertEqual(old["streamEpoch"], 0)
        self.assertEqual(json.loads(await self.receive(audio)), {"kind": "playbackEpochReady", "streamEpoch": 1})

        await audio.send(json.dumps({"kind": "captureFinal", "sampleCount": 1, "sequence": 1,
                                     "sampleOffset": "480", "streamEpoch": 0}))
        remainder = {**header, "sequence": 1, "sampleOffset": "480", "sampleCount": 1}
        await audio.send(encode_frame(self.sidecar.contracts, remainder, bytes(2)))
        new, _ = decode_frame(self.sidecar.contracts, await self.receive(audio))
        self.assertEqual(new, {**remainder, "direction": "playback", "streamEpoch": 1, "sampleOffset": "0"})
        await audio.send(encode_frame(self.sidecar.contracts, {**remainder, "direction": "playback"}, bytes(2)))
        await self.refuses(audio)

    async def test_epoch_changes_do_not_refill_the_physical_control_rate(self):
        new_credit = self.sidecar._control_credit

        def frozen_credit():
            credit = new_credit()
            started = credit.last
            credit.clock = lambda: started
            return credit

        self.sidecar._control_credit = frozen_credit
        control, paired = await self.pairing()
        command = await self.bind(control, paired)
        audio = await self.redeem(command)
        await self.receive(audio)
        burst = self.sidecar.limits["streamControl"]["messageBurst"]
        for epoch in range(1, burst + 2):
            await audio.send(json.dumps({"kind": "advanceEpoch", "direction": "capture", "streamEpoch": epoch}))
            if epoch <= burst:
                self.assertEqual(json.loads(await self.receive(audio)), {"kind": "captureEpochReady", "streamEpoch": epoch})
        await self.refuses(audio)

    async def test_integral_json_epoch_spellings_emit_the_same_binary_epoch(self):
        control, paired = await self.pairing()
        for spelling in ("1", "1.0", "1e0", "1.5", "true", "4294967296"):
            with self.subTest(spelling=spelling):
                audio = await self.redeem(await self.bind(control, paired))
                await self.receive(audio)
                await audio.send('{"kind":"advanceEpoch","direction":"playback","streamEpoch":' + spelling + '}')
                if spelling in {"1.5", "true", "4294967296"}:
                    await self.refuses(audio)
                    continue
                self.assertEqual(json.loads(await self.receive(audio)), {"kind": "playbackEpochReady", "streamEpoch": 1})
                header = {"direction": "capture", "sequence": 0, "streamEpoch": 0, "framingVersion": 1,
                          "sampleCount": 480, "sampleOffset": "0"}
                await audio.send(encode_frame(self.sidecar.contracts, header, bytes(960)))
                playback, _ = decode_frame(self.sidecar.contracts, await self.receive(audio))
                self.assertEqual(playback["streamEpoch"], 1)
                await audio.close()

    async def test_fragmented_and_coalesced_capture_counts_the_held_echo_at_capacity(self):
        control, paired = await self.pairing()
        command = await self.bind(control, paired)
        audio = await self.redeem(command)
        await self.receive(audio)
        record = self.sidecar.records[command["binding"]["audio"]["connectionId"]]
        physical = record.physical
        send = self.sidecar._send
        entered, release = asyncio.Event(), asyncio.Event()

        async def held_echo(socket, message, current):
            if socket is physical and isinstance(message, bytes):
                entered.set()
                await release.wait()
            await send(socket, message, current)

        self.sidecar._send = held_echo

        def capture(sequence, epoch=0, offset=None):
            header = {"direction": "capture", "sequence": sequence, "streamEpoch": epoch, "framingVersion": 1,
                      "sampleCount": 480, "sampleOffset": str(sequence * 480 if offset is None else offset)}
            return encode_frame(self.sidecar.contracts, header, bytes(960))

        try:
            frame = capture(0)
            await audio.send([frame[:40], frame[40:]])
            await asyncio.wait_for(entered.wait(), 2)
            self.assertEqual((physical.held_samples, physical.held_bytes), (480, 988))
            physical.data_received(b"".join(
                Frame(Opcode.BINARY, capture(sequence)).serialize(mask=True) for sequence in range(1, 10)
            ))
            self.assertEqual((physical.held_samples, physical.held_bytes), (4800, 9880))
            self.assertFalse(physical.overflowed)
            advance = {"kind": "advanceEpoch", "direction": "capture", "streamEpoch": 1}
            physical.data_received(Frame(Opcode.TEXT, json.dumps(advance).encode()).serialize(mask=True))
            physical.data_received(Frame(Opcode.BINARY, capture(10)).serialize(mask=True))
            self.assertTrue(physical.overflowed)
            self.assertEqual((physical.held_samples, physical.held_bytes), (4800, 9880))
        finally:
            release.set()
        self.assertEqual(json.loads(await self.receive(audio)), {
            "kind": "audioDiscontinuity", "direction": "capture", "streamEpoch": 0, "code": "AUDIO_DISCONTINUITY",
        })
        await self.refuses(audio)
        fresh = await self.bind(control, paired)
        self.assertEqual(json.loads(await self.receive(await self.redeem(fresh))), fresh["binding"]["audio"])

    async def test_profile_playback_leaves_capture_overflow_reporting_to_the_reader(self):
        control, paired = await self.pairing()
        command = await self.bind(control, paired)
        admission = command["binding"]["audio"]
        entered, release = asyncio.Event(), asyncio.Event()

        class ContinuousPipeline:
            continuous = True

            async def capture(self, pcm):
                entered.set()
                await release.wait()

        profile = ProfileSession(self.sidecar, None, admission["session"], lambda: None)
        profile.pipeline = ContinuousPipeline()
        profile.ready = True
        self.sidecar._echo = profile.run_audio
        audio = await self.redeem(command)
        await self.receive(audio)
        physical = self.sidecar.records[admission["connectionId"]].physical

        def capture(sequence):
            raw = encode_frame(self.sidecar.contracts, {
                "direction": "capture", "sequence": sequence, "streamEpoch": 0, "framingVersion": 1,
                "sampleCount": 480, "sampleOffset": str(sequence * 480),
            }, bytes(960))
            return Frame(Opcode.BINARY, raw).serialize(mask=True)

        try:
            physical.data_received(capture(0))
            await asyncio.wait_for(entered.wait(), 2)
            physical.data_received(b"".join(capture(sequence) for sequence in range(1, 11)))
            self.assertTrue(physical.overflowed)
            await profile.audio(bytes(960))
        finally:
            release.set()

        self.assertEqual(json.loads(await self.receive(audio)), {
            "kind": "audioDiscontinuity", "direction": "capture", "streamEpoch": 0, "code": "AUDIO_DISCONTINUITY",
        })
        await audio.close()
        self.assertTrue(profile.ready)

    async def test_overflow_during_capture_ready_orders_report_or_retires_on_uncertain_drain(self):
        control, paired = await self.pairing()
        send = self.sidecar._send
        for uncertain in (False, True):
            with self.subTest(uncertain=uncertain):
                command = await self.bind(control, paired)
                audio = await self.redeem(command)
                await self.receive(audio)
                physical = self.sidecar.records[command["binding"]["audio"]["connectionId"]].physical
                release = asyncio.Event()

                async def held_ready(socket, message, current):
                    await send(socket, message, current)
                    if socket is physical and isinstance(message, dict) and message.get("kind") == "captureEpochReady":
                        await release.wait()
                        if uncertain:
                            raise TimeoutError
                        current()

                self.sidecar._send = held_ready
                try:
                    await audio.send(json.dumps({"kind": "advanceEpoch", "direction": "capture", "streamEpoch": 1}))
                    self.assertEqual(json.loads(await self.receive(audio)), {"kind": "captureEpochReady", "streamEpoch": 1})
                    frames = []
                    for sequence in range(11):
                        header = {"direction": "capture", "sequence": sequence, "streamEpoch": 1, "framingVersion": 1,
                                  "sampleCount": 480, "sampleOffset": str(sequence * 480)}
                        raw = encode_frame(self.sidecar.contracts, header, bytes(960))
                        frames.append(Frame(Opcode.BINARY, raw).serialize(mask=True))
                    physical.data_received(b"".join(frames))
                    self.assertTrue(physical.overflowed)
                    self.assertEqual((physical.held_samples, physical.held_bytes), (4800, 9880))
                finally:
                    release.set()
                if not uncertain:
                    self.assertEqual(json.loads(await self.receive(audio)), {
                        "kind": "audioDiscontinuity", "direction": "capture", "streamEpoch": 1,
                        "code": "AUDIO_DISCONTINUITY",
                    })
                await self.refuses(audio)
                self.sidecar._send = send

    async def test_native_pong_budget_before_admission(self):
        socket = await self.connect(self.bundle["endpoint"])
        await asyncio.wait_for(await socket.ping(b"normal"), 2)
        pongs = []
        for index in range(self.sidecar.limits["nativeControl"]["messageBurst"] + 1):
            try:
                pongs.append(await socket.ping(bytes([index])))
            except ConnectionClosed:
                break
        await self.refuses(socket)
        await asyncio.gather(*pongs, return_exceptions=True)
        await self.pairing()

    async def test_ordinary_capture_at_twenty_ms_cadence_and_live_control(self):
        control, paired = await self.pairing()
        command = await self.bind(control, paired)
        audio = await self.redeem(command)
        await self.receive(audio)
        start = self.sidecar.loop.time()
        for sequence in range(12):
            await asyncio.sleep(max(0, start + sequence * 0.020 - self.sidecar.loop.time()))
            header = {"direction": "capture", "sequence": sequence, "streamEpoch": 0, "framingVersion": 1,
                      "sampleCount": 480, "sampleOffset": str(sequence * 480)}
            await audio.send(encode_frame(self.sidecar.contracts, header, bytes(960)))
            playback, _ = decode_frame(self.sidecar.contracts, await self.receive(audio))
            self.assertEqual(playback, {**header, "direction": "playback"})
        await asyncio.wait_for(await control.ping(b"paired"), 2)
