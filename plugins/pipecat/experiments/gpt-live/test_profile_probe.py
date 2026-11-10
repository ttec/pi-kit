"""Executable baselines against the installed, unmodified Pipecat wheel."""

import asyncio
import base64
from contextlib import asynccontextmanager
from copy import deepcopy
from http import HTTPStatus
from importlib import metadata
from io import BytesIO
from ipaddress import ip_address
import json
import socket
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch


BLOCKED_DESTINATIONS = []


def require_loopback(host):
    if isinstance(host, bytes):
        host = host.decode("ascii")
    try:
        if ip_address(host).is_loopback:
            return
    except ValueError:
        pass
    BLOCKED_DESTINATIONS.append(host)
    raise OSError("offline probe blocked a non-loopback destination")


def guarded_socket_method(method):
    def guarded(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            require_loopback(address[0])
        return method(sock, address)
    return guarded


original_getaddrinfo = socket.getaddrinfo


def guarded_getaddrinfo(host, *args, **kwargs):
    if host is not None:
        require_loopback(host)
    return original_getaddrinfo(host, *args, **kwargs)


# Install before importing any SDK or service. The negative activation probe
# below exercises this guard at the actual asyncio/WebSocket transport seam.
for method in ("connect", "connect_ex"):
    patcher = patch.object(socket.socket, method, guarded_socket_method(getattr(socket.socket, method)))
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)
patcher = patch.object(socket, "getaddrinfo", guarded_getaddrinfo)
patcher.start()
unittest.addModuleCleanup(patcher.stop)

from loguru import logger
from pipecat.frames.frames import (
    InputAudioRawFrame, LLMContextFrame, LLMFullResponseEndFrame, LLMFullResponseStartFrame, LLMTextFrame,
    SpeechOutputAudioRawFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.services.llm_service import LLMService, LLMSettings
from pipecat.services.openai.live import events, llm as live_module
from pipecat.services.openai.live.llm import ClientDelegation, OpenAILiveLLMService
from pipecat.services.openai.responses.llm import OpenAIResponsesLLMService
from pipecat.workers.llm.backend_llm_worker import BackendLLMWorker


from pipecat.workers.runner import WorkerRunner
from websockets.asyncio.server import serve

from profile_probe import (
    Contracts,
    ExactWorkerIngress,
    FIXED,
    FragmentProbe,
    HEADER,
    PlaybackProbe,
    Rejected,
    SessionLedger,
    connect_loopback,
    decode_audio,
    delegation_read_context,
    fixed_hash,
    make_live,
)


EXACT_TEXT = " \t  Preserve A0042, ä and 🐝.\n\u00a0"


class PackageBaseline(unittest.IsolatedAsyncioTestCase):
    async def test_native_wheels_and_supported_sdk_imports(self):
        import numpy as np
        import onnxruntime
        from openai.resources.live.live import AsyncLiveConnection
        from PIL import Image
        import soundfile
        import soxr
        import websockets.speedups

        for package, version in {
            "pipecat-ai": "1.15.0", "openai": "3.48.0", "jsonschema": "4.26.0", "websockets": "17.4",
        }.items():
            self.assertEqual(metadata.version(package), version)
        self.assertTrue(AsyncLiveConnection)
        self.assertTrue(websockets.speedups)
        pcm = soxr.resample(np.zeros(960, dtype=np.int16), 48000, 24000)
        self.assertEqual((len(pcm), pcm.dtype), (480, np.dtype("int16")))
        audio = BytesIO()
        soundfile.write(audio, pcm, 24000, format="WAV", subtype="PCM_16")
        audio.seek(0)
        decoded, rate = soundfile.read(audio, dtype="int16")
        self.assertEqual(rate, 24000)
        np.testing.assert_array_equal(decoded, pcm)
        image = BytesIO()
        Image.new("RGB", (1, 1)).save(image, format="PNG")
        self.assertGreater(image.getbuffer().nbytes, 0)
        self.assertIn("CPUExecutionProvider", onnxruntime.get_available_providers())
    async def test_original_responses_socket_is_blocked_before_dns(self):
        service = OpenAIResponsesLLMService(api_key="offline-probe")
        service.push_error = AsyncMock()
        previous = len(BLOCKED_DESTINATIONS)
        with patch("websockets.asyncio.client.get_proxy", return_value=None):
            await service._connect_websocket()
        self.assertEqual(BLOCKED_DESTINATIONS[previous:], ["api.openai.com"])
        self.assertIsNone(service._websocket)
        self.assertIn("offline probe blocked", service.push_error.await_args.kwargs["error_msg"])

    async def test_stock_context_update_does_not_send_typed_input(self):
        live = OpenAILiveLLMService(
            api_key="offline-probe",
            settings=OpenAILiveLLMService.Settings(model="gpt-live-1", store=False),
            delegation=ClientDelegation(backend="offline-probe"),
        )
        live.send_client_event = AsyncMock()
        context = LLMContext()
        await live._handle_context(context)
        context.add_message({"role": "user", "content": EXACT_TEXT})
        await live._handle_context(context)
        events_sent = [call.args[0] for call in live.send_client_event.await_args_list]
        self.assertEqual(len(events_sent), 1)
        self.assertIsInstance(events_sent[0], events.SessionStartEvent)

    async def test_stock_message_job_is_lossy_at_its_user_message_boundary(self):
        worker = BackendLLMWorker(llm=OfflineBackend())
        worker._attached = object()
        worker.queue_frame = AsyncMock()
        worker.send_job_response = AsyncMock()
        await worker.handle_message(SimpleNamespace(job_id="probe", payload={"request": EXACT_TEXT}))
        frame = worker.queue_frame.await_args.args[0]
        self.assertEqual(frame.messages, [{"role": "user", "content": EXACT_TEXT.strip()}])
        self.assertNotEqual(frame.messages[0]["content"].encode(), EXACT_TEXT.encode())
        worker.send_job_response.assert_awaited_once_with("probe", {"backend": "idle"})

    async def test_stock_audio_delta_has_no_interruption_or_provider_epoch(self):
        live = OpenAILiveLLMService(api_key="offline-probe")
        live.push_frame = AsyncMock()
        evt = events.parse_server_event(
            '{"type":"session.output_audio.delta","event_id":"test","delta":"AAE="}'
        )
        await live._handle_server_event(evt)
        (frame,) = live.push_frame.await_args.args
        self.assertEqual((frame.sample_rate, frame.num_channels, frame.audio), (24000, 1, b"\x00\x01"))
        self.assertFalse(hasattr(frame, "stream_epoch"))
        self.assertFalse(hasattr(frame, "start_ms"))

    async def test_local_gap_is_not_a_provider_finalization_event(self):
        evt = events.parse_server_event(
            '{"type":"session.input_transcript.delta","event_id":"test",'
            '"delta":"  A ","start_ms":5,"end_ms":40}'
        )
        self.assertEqual((evt.role, evt.delta, evt.start_ms, evt.end_ms), ("user", "  A ", 5, 40))
        self.assertFalse(hasattr(evt, "utterance_id"))
        self.assertFalse(hasattr(evt, "final"))


def config(contracts, voice="marin", language="English"):
    snapshot = contracts.fixture("saved-config-snapshot")
    snapshot.update(
        pluginId="pipecat", profileId="gpt-live", fixedConfig=deepcopy(FIXED),
        mutableConfig={"voice": voice, "language": language},
    )
    return snapshot


def confirmed_checkpoint(state):
    return {
        "pluginId": "pipecat", "fixedConfigHash": fixed_hash(), "formatVersion": 1,
        "revision": 1, "throughHistorySeq": 2, "state": state,
        "persistedAt": "2026-11-09T12:00:00Z",
    }


def transcript(role, event_id, text, start, end):
    return events.parse_server_event(json.dumps({
        "type": f"session.{'input' if role == 'user' else 'output'}_transcript.delta",
        "event_id": event_id, "delta": text, "start_ms": start, "end_ms": end,
    }))


class AdapterProbes(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.contracts = Contracts()
        self.accepted = self.contracts.fixture("host-forwards-exact-text-after-storing-it")
        self.accepted["seq"] = 1
        self.accepted["payload"]["text"] = EXACT_TEXT
        self.session = self.accepted["session"]
        self.ledger = SessionLedger(self.contracts, self.session)

    async def test_exact_input_ack_conflict_and_confirmed_resume(self):
        apply = AsyncMock()
        acknowledged, echo = await self.ledger.accept_text(self.accepted, apply)
        apply.assert_awaited_once_with(EXACT_TEXT)
        self.assertEqual(acknowledged["payload"]["messageId"], self.accepted["payload"]["messageId"])
        self.assertEqual(echo["payload"]["text"], EXACT_TEXT)
        self.assertEqual(echo["payload"]["inputId"], self.accepted["payload"]["inputId"])
        replay = deepcopy(self.accepted)
        replay["seq"] = 2
        self.assertEqual(await self.ledger.accept_text(replay, apply), ())
        replay["seq"] = 3
        replay["payload"]["text"] = EXACT_TEXT.strip()
        with self.assertRaisesRegex(Rejected, "ID_CONFLICT"):
            await self.ledger.accept_text(replay, apply)

        state = self.ledger.state()
        checkpoint = {
            "pluginId": "pipecat", "fixedConfigHash": fixed_hash(), "formatVersion": 1,
            "revision": 1, "throughHistorySeq": 2, "state": state,
            "persistedAt": "2026-11-09T12:00:00Z",
        }
        self.ledger.close()
        successor = {**self.session, "sessionId": "77777777-7777-4777-8777-777777777777",
                     "generation": self.session["generation"] + 1}
        restored = SessionLedger(self.contracts, successor, checkpoint)
        self.assertEqual(restored.seed_context().messages[0]["content"], EXACT_TEXT)
        replay.update(session=successor, seq=1)
        replay["payload"]["text"] = EXACT_TEXT
        self.assertEqual(await restored.accept_text(replay, apply), ())
        self.assertEqual(apply.await_count, 1)

        checkpoint["formatVersion"] = 2
        with self.assertRaisesRegex(Rejected, "STATE_INCOMPATIBLE"):
            SessionLedger(self.contracts, successor, checkpoint)

    async def test_message_id_is_reserved_while_first_apply_is_held(self):
        entered = asyncio.Event()
        release = asyncio.Event()

        async def hold(_text):
            entered.set()
            await release.wait()

        apply = AsyncMock(side_effect=hold)
        first = asyncio.create_task(self.ledger.accept_text(self.accepted, apply))
        try:
            async with asyncio.timeout(2):
                await entered.wait()
            conflict = deepcopy(self.accepted)
            conflict["seq"] = 2
            conflict["payload"]["inputId"] = "77777777-7777-4777-8777-777777777777"
            with self.assertRaisesRegex(Rejected, "ID_CONFLICT"):
                async with asyncio.timeout(1):
                    await self.ledger.accept_text(conflict, apply)
            apply.assert_awaited_once_with(EXACT_TEXT)
        finally:
            release.set()
            await first

    async def test_invalid_nested_checkpoint_fails_before_adoption(self):
        await self.ledger.accept_text(self.accepted, AsyncMock())
        state = self.ledger.state()
        input_id = self.accepted["payload"]["inputId"]
        message_id = self.accepted["payload"]["messageId"]
        state["operations"]["old-delegation"] = {
            "callId": "77777777-7777-4777-8777-777777777777", "status": "readReplied",
            "inputMessageIds": [message_id],
        }
        checkpoint = confirmed_checkpoint(state)
        self.assertEqual(SessionLedger(self.contracts, self.session, checkpoint).state(), state)

        mutations = (
            lambda state: state["messages"].update({message_id: {}}),
            lambda state: state["messages"][message_id].update(text="altered"),
            lambda state: state["inputs"][input_id].update(applied=False),
            lambda state: state["inputs"][input_id]["payload"].update(inputId=message_id),
            lambda state: state["operations"]["old-delegation"].update(callId="wrong"),
            lambda state: state["operations"]["old-delegation"].update(status="unknown"),
            lambda state: state["operations"]["old-delegation"].update(inputMessageIds=["missing"]),
        )
        for change in mutations:
            bad = deepcopy(checkpoint)
            change(bad["state"])
            with self.assertRaisesRegex(Rejected, "STATE_INCOMPATIBLE"):
                SessionLedger(self.contracts, self.session, bad)

    async def test_factory_rejects_non_loopback_before_service_construction(self):
        for endpoint in (
            None, "", "wss://api.openai.com/v1/live/sessions", "ws://localhost:12345",
            "ws://127.0.0.1:65536", "ws://127.0.0.1:0", "ws://127.0.0.1:80@api.openai.com",
            "ws://127.0.0.1:80?next=api.openai.com",
        ):
            with self.subTest(endpoint=endpoint), patch("profile_probe.OfflineLiveService") as ctor:
                with self.assertRaisesRegex(Rejected, "OFFLINE_ENDPOINT_REQUIRED"):
                    make_live(self.contracts, config(self.contracts), endpoint=endpoint)
                ctor.assert_not_called()
        with patch("profile_probe.OfflineLiveService") as ctor:
            with self.assertRaises(TypeError):
                make_live(self.contracts, config(self.contracts))
            ctor.assert_not_called()

    async def test_late_context_proof_after_close_stays_unknown(self):
        async def late(_text):
            self.ledger.close()

        with self.assertRaisesRegex(Rejected, "SESSION_STALE"):
            await self.ledger.accept_text(self.accepted, late)
        record = self.ledger.state()["inputs"][self.accepted["payload"]["inputId"]]
        self.assertFalse(record["applied"])
        self.assertEqual(self.ledger.seed_context().messages, [])
        self.assertEqual(self.ledger.output_seq, 0)
        restored = SessionLedger(self.contracts, self.session, confirmed_checkpoint(self.ledger.state()))
        self.assertEqual(restored.seed_context().messages, [])
        apply = AsyncMock()
        with self.assertRaisesRegex(Rejected, "APPLICATION_UNKNOWN"):
            await restored.accept_text(self.accepted, apply)
        apply.assert_not_awaited()

    async def test_bound_input_checks_shape_generation_and_utf8(self):
        apply = AsyncMock()
        wrong = deepcopy(self.accepted)
        wrong["session"]["generation"] += 1
        with self.assertRaisesRegex(Rejected, "SESSION_STALE"):
            await self.ledger.accept_text(wrong, apply)
        for bad_text in ("\ufeff\u2003", "🐝" * 16385, "\udfff"):
            wrong = deepcopy(self.accepted)
            wrong["payload"]["text"] = bad_text
            with self.assertRaisesRegex(Rejected, "INVALID_ARGUMENT"):
                await self.ledger.accept_text(wrong, apply)
        wrong = deepcopy(self.accepted)
        wrong["payload"]["secret"] = "synthetic"
        with self.assertRaisesRegex(Rejected, "INVALID_ARGUMENT"):
            await self.ledger.accept_text(wrong, apply)
        apply.assert_not_awaited()

    async def test_binary_audio_matches_published_framing_vectors(self):
        vectors = self.contracts.catalogs["C-A"]["semanticFixtures"]
        for vector in vectors:
            if vector["kind"] != "binary":
                continue
            packet = bytes.fromhex(vector["hex"]) + bytes(vector.get("trailingZeroBytes", 0))
            with self.subTest(vector=vector["name"]):
                if vector["expectedHeader"] is None:
                    with self.assertRaises(Rejected):
                        decode_audio(self.contracts, packet)
                else:
                    header, pcm = decode_audio(self.contracts, packet)
                    self.assertEqual(header, vector["expectedHeader"])
                    self.assertEqual(len(pcm), 2 * header["sampleCount"])

    async def test_local_epoch_clears_queue_and_never_relabels_late_pcm(self):
        playback = PlaybackProbe(self.contracts)
        old_source = object()
        playback.provider_source = old_source
        self.assertTrue(playback.enqueue(old_source, 0, bytes(6000)))
        packet = playback.drain_one()
        self.assertEqual(HEADER.unpack_from(packet), (b"PKAU", 1, 2, 0, 0, 0, 2400, 0))
        self.assertEqual(playback.samples_queued, 600)

        control = {"kind": "advanceEpoch", "direction": "playback", "streamEpoch": 1}
        playback.advance(control)
        self.assertIsNone(playback.drain_one())
        self.assertFalse(playback.enqueue(old_source, 0, bytes(2)))
        self.assertFalse(playback.enqueue(old_source, 1, bytes(2)))
        with self.assertRaises(Rejected):
            playback.advance(control)
        fresh_source = object()
        playback.provider_source = fresh_source
        self.assertTrue(playback.enqueue(fresh_source, 1, bytes(2)))
        self.assertEqual(HEADER.unpack_from(playback.drain_one()), (b"PKAU", 1, 2, 0, 1, 1, 1, 0))
        self.assertTrue(playback.enqueue(fresh_source, 1, bytes(9600)))
        with self.assertRaisesRegex(Rejected, "AUDIO_DISCONTINUITY"):
            playback.enqueue(fresh_source, 1, bytes(2))
        self.assertIsNone(playback.drain_one())

    async def test_overlapping_fragments_keep_roles_spaces_and_raw_late_intervals(self):
        recorder = FragmentProbe(self.ledger)
        user = recorder.receive(self.session, transcript("user", "u1", "  first", 5, 70))
        assistant = recorder.receive(self.session, transcript("assistant", "a1", "Yes", 20, 60))
        continued = recorder.receive(self.session, transcript("user", None, "  second\n", 70, 120))
        self.assertNotEqual(user["payload"]["utteranceId"], assistant["payload"]["utteranceId"])
        self.assertEqual(user["payload"]["utteranceId"], continued["payload"]["utteranceId"])
        local_final = recorder.close_group("user")
        self.assertEqual(local_final["payload"]["text"], "  first  second\n")
        self.assertIsNone(recorder.receive(self.session, transcript("user", "late", " late", 58, 68)))
        self.assertEqual(recorder.received[-1]["startMs"], 58)
        self.assertIsNone(recorder.received[-2]["providerEventId"])
        self.assertEqual(self.ledger.state()["messages"], {})
        self.ledger.close()
        with self.assertRaisesRegex(Rejected, "SESSION_STALE"):
            recorder.receive(self.session, transcript("assistant", "lost", " late", 140, 150))

    async def test_read_only_delegation_keeps_its_identity_without_granting_authority(self):
        await self.ledger.accept_text(self.accepted, AsyncMock())
        call = self.contracts.fixture("latest-is-total-not-page-size")
        reply = {
            "v": 1, "callId": call["callId"], "ok": False,
            "error": {"code": "ACCESS_DENIED", "message": "Zugriff fehlt", "recovery": "none"},
        }
        delegation = events.DelegationMetadata(id="opaque-provider-id", target="client")
        mismatched = {**reply, "callId": "77777777-7777-4777-8777-777777777777"}
        with self.assertRaisesRegex(Rejected, "ID_CONFLICT"):
            delegation_read_context(self.ledger, self.session, delegation, [], call, mismatched)
        with self.assertRaisesRegex(Rejected, "UNSUPPORTED_OPTION"):
            delegation_read_context(self.ledger, self.session, delegation, [], {**call, "op": "sendChatMessage"}, reply)
        result = delegation_read_context(self.ledger, self.session, delegation, [], call, reply)
        self.assertEqual(result["inputs"], [self.accepted["payload"]["messageId"]])
        self.assertEqual(result["delegationId"], delegation.id)
        self.assertEqual(result["result"]["error"]["code"], "ACCESS_DENIED")
        self.assertEqual(self.ledger.state()["operations"][delegation.id]["callId"], call["callId"])
        with self.assertRaisesRegex(Rejected, "ID_CONFLICT"):
            delegation_read_context(self.ledger, self.session, delegation, [], call, reply)

    async def test_settings_are_startup_fixed_and_unsupported_values_fail(self):
        settings = config(self.contracts)
        live = make_live(self.contracts, settings, endpoint="ws://127.0.0.1:12345")
        live.send_client_event = AsyncMock()
        await live._handle_context(LLMContext())
        first = live.send_client_event.await_args.args[0].to_payload()["session"]
        self.assertEqual(first["audio"]["output"]["voice"], "marin")
        self.assertIs(first["store"], False)
        self.assertEqual(first["delegation"]["type"], "client")
        self.assertEqual(first["model"], "gpt-live-1")
        settings["mutableConfig"] = {"voice": "nuri", "language": "German"}
        next_live = make_live(self.contracts, settings, endpoint="ws://127.0.0.1:12345")
        next_live.send_client_event = AsyncMock()
        await next_live._handle_context(LLMContext())
        second = next_live.send_client_event.await_args.args[0].to_payload()["session"]
        self.assertEqual(second["audio"]["output"]["voice"], "nuri")
        self.assertIn("German", second["instructions"])
        settings["fixedConfig"]["model"] = "gpt-realtime"
        with self.assertRaisesRegex(Rejected, "UNSUPPORTED_OPTION"):
            make_live(self.contracts, settings, endpoint="ws://127.0.0.1:12345")

    async def test_enabled_generated_shapes_use_published_fixtures(self):
        enabled = {
            "VoicePluginConfigSnapshot", "VoiceHostSessionEvent", "VoicePluginSessionEvent",
            "VoiceAudioHeader", "VoiceAudioStreamControl", "VoiceCheckpoint",
            "GetChatHistoryCall", "GetChatHistoryReply",
        }
        for fixture in self.contracts.fixtures.values():
            if fixture["schema"] not in enabled:
                continue
            with self.subTest(fixture=fixture["name"]):
                if fixture["valid"]:
                    self.contracts.validate(fixture["contract"], fixture["schema"], fixture["input"])
                    self.assertEqual(fixture["input"], fixture["expected"])
                else:
                    with self.assertRaises(Rejected):
                        self.contracts.validate(fixture["contract"], fixture["schema"], fixture["input"])


class OfflineBackend(LLMService):
    """Network-inert LLM; native Pipecat workers still run their real pipelines."""

    def __init__(self):
        super().__init__(settings=LLMSettings(
            model="offline-probe", temperature=None, max_tokens=None, top_p=None, top_k=None,
            frequency_penalty=None, presence_penalty=None, seed=None,
            filter_incomplete_user_turns=False, user_turn_completion_config=None,
        ))
        self.received = asyncio.Queue()
        self.release_delegation = asyncio.Event()
        self.delegation_outcome = asyncio.Queue()

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMContextFrame):
            await self.push_frame(LLMFullResponseStartFrame())
            await self.received.put(deepcopy(frame.context.messages))
            if "retirement fixture" in frame.context.messages[-1]["content"]:
                try:
                    await self.release_delegation.wait()
                    await self.push_frame(LLMTextFrame(">> Old backend result."))
                except asyncio.CancelledError:
                    await self.delegation_outcome.put("cancelled")
                    raise
                else:
                    await self.delegation_outcome.put("released")
            await self.push_frame(LLMFullResponseEndFrame())
        else:
            await self.push_frame(frame, direction)


class WorkerProbe(unittest.IsolatedAsyncioTestCase):
    async def test_busy_exact_text_stays_unknown_without_retrying_ingress(self):
        contracts = Contracts()
        accepted = contracts.fixture("host-forwards-exact-text-after-storing-it")
        accepted["seq"] = 1
        accepted["payload"]["text"] = EXACT_TEXT
        session = accepted["session"]
        ledger = SessionLedger(contracts, session)
        llm = OfflineBackend()
        worker = BackendLLMWorker(llm=llm, name="offline-busy-exact")
        ingress = ExactWorkerIngress(worker)
        apply = AsyncMock(wraps=ingress.apply)
        ready = asyncio.Event()
        settled = asyncio.Event()

        @worker.event_handler("on_pipeline_started")
        async def started(_worker, _frame):
            ready.set()

        @worker.assistant_aggregator.event_handler("on_after_process_frame")
        async def processed(_aggregator, frame):
            if isinstance(frame, LLMFullResponseEndFrame):
                settled.set()

        runner = WorkerRunner(handle_sigint=False)
        await runner.add_workers(worker)
        running = asyncio.create_task(runner.run())
        try:
            async with asyncio.timeout(8):
                await ready.wait()
                prior_text = "Run the retirement fixture."
                await ingress.apply(prior_text)
                prior_context = await llm.received.get()
                self.assertEqual(prior_context[-1], {"role": "user", "content": prior_text})
                self.assertTrue(worker.working)

                with self.assertRaisesRegex(Rejected, "APPLICATION_UNKNOWN"):
                    await ledger.accept_text(accepted, apply)
                self.assertEqual(ledger.output_seq, 0)
                state = ledger.state()
                input_id = accepted["payload"]["inputId"]
                self.assertEqual(state["inputs"][input_id], {"payload": accepted["payload"], "applied": False})
                self.assertEqual(state["messages"], {})

                llm.release_delegation.set()
                self.assertEqual(await llm.delegation_outcome.get(), "released")
                await settled.wait()
                self.assertFalse(worker.working)

                replay = deepcopy(accepted)
                replay["seq"] = 2
                with self.assertRaisesRegex(Rejected, "APPLICATION_UNKNOWN"):
                    await ledger.accept_text(replay, apply)
                conflict = deepcopy(replay)
                conflict["seq"] = 3
                conflict["payload"]["inputId"] = "77777777-7777-4777-8777-777777777777"
                with self.assertRaisesRegex(Rejected, "ID_CONFLICT"):
                    await ledger.accept_text(conflict, apply)
                ledger.close()

                successor = {**session, "sessionId": "77777777-7777-4777-8777-777777777777",
                             "generation": session["generation"] + 1}
                restored = SessionLedger(contracts, successor, confirmed_checkpoint(state))
                self.assertEqual(restored.seed_context().messages, [])
                replay.update(session=successor, seq=1)
                with self.assertRaisesRegex(Rejected, "APPLICATION_UNKNOWN"):
                    await restored.accept_text(replay, apply)
                self.assertEqual((ledger.output_seq, restored.output_seq), (0, 0))
                apply.assert_awaited_once_with(EXACT_TEXT)

                sentinel = " \t Idle sentinel with ä.\n\u00a0"
                await ingress.apply(sentinel)
                observed = await llm.received.get()
                self.assertEqual([message for message in observed if message["role"] == "user"], [
                    {"role": "user", "content": prior_text},
                    {"role": "user", "content": sentinel},
                ])
        finally:
            llm.release_delegation.set()
            async with asyncio.timeout(8):
                await runner.cancel()
                await running

    async def test_exact_text_reaches_real_same_worker_context(self):
        llm = OfflineBackend()
        worker = BackendLLMWorker(llm=llm, name="offline-probe")
        ready = asyncio.Event()

        @worker.event_handler("on_pipeline_started")
        async def started(_worker, _frame):
            ready.set()

        ingress = ExactWorkerIngress(worker)
        runner = WorkerRunner(handle_sigint=False)
        await runner.add_workers(worker)
        running = asyncio.create_task(runner.run())
        try:
            async with asyncio.timeout(8):
                await ready.wait()
                await ingress.apply(EXACT_TEXT)
                observed = await llm.received.get()
            self.assertEqual(observed[-1], {"role": "user", "content": EXACT_TEXT})
            self.assertEqual(worker.context.messages[-1], observed[-1])
        finally:
            async with asyncio.timeout(8):
                await runner.cancel()
                await running


@asynccontextmanager
async def live_connect_probe(endpoint):
    contracts = Contracts()
    live = make_live(contracts, config(contracts), endpoint=endpoint)
    live._attach_backend = AsyncMock()
    live.push_error = AsyncMock()
    live.create_task = asyncio.create_task
    try:
        async with asyncio.timeout(4):
            await live._connect()
        yield live
    finally:
        async with asyncio.timeout(4):
            if live._websocket is not None:
                await live._websocket.close()
            if live._receive_task is not None:
                await live._receive_task


def loopback_endpoint(server):
    return f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"


class TransportProbe(unittest.IsolatedAsyncioTestCase):
    async def test_connector_rejects_unvalidated_destinations_headers_and_overrides(self):
        endpoint = "ws://127.0.0.1:12345"
        headers = {"Authorization": "Bearer offline-probe"}
        with patch("profile_probe.websocket_connect") as native:
            with self.assertRaisesRegex(Rejected, "OFFLINE_ENDPOINT_REQUIRED"):
                connect_loopback(uri="ws://outside.invalid", additional_headers=headers)
            with self.assertRaisesRegex(Rejected, "OFFLINE_HEADERS_REQUIRED"):
                connect_loopback(uri=endpoint, additional_headers={**headers, "Host": "outside.invalid"})
            for options in ({"proxy": True}, {"host": "outside.invalid"}, {"port": 443}, {"sock": object()}):
                with self.subTest(options=tuple(options)), self.assertRaises(TypeError):
                    connect_loopback(uri=endpoint, additional_headers=headers, **options)
            native.assert_not_called()

    async def test_cancelled_connect_restores_native_seam_and_releases_scope(self):
        contracts = Contracts()
        endpoint = "ws://127.0.0.1:12345"
        first = make_live(contracts, config(contracts), endpoint=endpoint)
        second = make_live(contracts, config(contracts), endpoint=endpoint)
        original = live_module.websocket_connect
        entered = asyncio.Event()

        async def hold(_service):
            entered.set()
            await asyncio.Future()

        with patch.object(OpenAILiveLLMService, "_connect", new=hold):
            running = asyncio.create_task(first._connect())
            try:
                async with asyncio.timeout(2):
                    await entered.wait()
                self.assertIs(live_module.websocket_connect, connect_loopback)
                with self.assertRaisesRegex(Rejected, "OFFLINE_CONNECT_BUSY"):
                    await second._connect()
            finally:
                running.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await running
        self.assertIs(live_module.websocket_connect, original)
        with patch.object(OpenAILiveLLMService, "_connect", new_callable=AsyncMock) as connect:
            await second._connect()
        connect.assert_awaited_once()
        self.assertIs(live_module.websocket_connect, original)

    async def test_literal_loopback_bypasses_local_proxy_connect_trap(self):
        proxy_requests = []
        proxy_tasks = []
        peer_requests = []

        async def trap(reader, writer):
            proxy_tasks.append(asyncio.current_task())
            try:
                async with asyncio.timeout(2):
                    proxy_requests.append(await reader.readuntil(b"\r\n\r\n"))
                writer.write(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        async def peer(socket):
            peer_requests.append(socket.request.path)
            await socket.wait_closed()

        async with await asyncio.start_server(trap, "127.0.0.1", 0) as proxy:
            async with serve(peer, "127.0.0.1", 0) as endpoint:
                proxy_uri = loopback_endpoint(proxy).replace("ws://", "http://", 1)
                with patch("websockets.asyncio.client.get_proxy", return_value=proxy_uri) as discovery:
                    async with live_connect_probe(loopback_endpoint(endpoint)) as live:
                        direct_connection = live._websocket is not None
                await asyncio.gather(*proxy_tasks)
        self.assertEqual(proxy_requests, [], "the local proxy must receive no CONNECT request")
        self.assertEqual(proxy_tasks, [], "the local proxy must receive no TCP connection")
        self.assertTrue(direct_connection)
        self.assertEqual(peer_requests, ["/"])
        discovery.assert_not_called()

    async def test_cross_origin_redirect_stops_before_next_dial(self):
        redirect_requests = []
        alternate_requests = []

        async def peer(socket):
            alternate_requests.append(socket.request.path)
            await socket.wait_closed()

        def redirect(connection, request):
            redirect_requests.append(request.path)
            response = connection.respond(HTTPStatus.FOUND, "Synthetic redirect")
            response.headers["Location"] = location
            return response

        async with serve(peer, "127.0.0.1", 0) as alternate:
            async with serve(peer, "127.0.0.1", 0, process_request=redirect) as endpoint:
                loop = asyncio.get_running_loop()
                for location in ("ws://outside.invalid/escaped", loopback_endpoint(alternate) + "/escaped"):
                    previous = len(BLOCKED_DESTINATIONS)
                    with (
                        self.subTest(location=location),
                        patch("websockets.asyncio.client.get_proxy", return_value=None),
                        patch.object(loop, "create_connection", wraps=loop.create_connection) as dial,
                    ):
                        async with live_connect_probe(loopback_endpoint(endpoint)) as live:
                            self.assertIsNone(live._websocket)
                            self.assertEqual(BLOCKED_DESTINATIONS[previous:], [])
                            self.assertIn("cross-origin redirect", live.push_error.await_args.kwargs["error_msg"])
                        self.assertEqual(dial.await_count, 1)
                        self.assertEqual(dial.await_args.kwargs["host"], "127.0.0.1")
                        self.assertEqual(dial.await_args.kwargs["port"], endpoint.sockets[0].getsockname()[1])
        self.assertEqual(redirect_requests, ["/", "/"])
        self.assertEqual(alternate_requests, [])


class WireProbe(unittest.IsolatedAsyncioTestCase):
    async def test_loopback_duplex_and_reset_exposes_native_shutdown_defect(self):
        active_tasks = asyncio.all_tasks()
        initial_blocked = len(BLOCKED_DESTINATIONS)
        errors = []
        log_handler = logger.add(
            lambda message: errors.append(message.record), level="ERROR",
            filter=lambda record: record["name"].startswith("pipecat"),
        )
        self.addCleanup(logger.remove, log_handler)
        starts = asyncio.Queue()
        capture_bytes = asyncio.Queue()
        audio_frames = asyncio.Queue()
        ready = asyncio.Queue()
        attached = asyncio.Queue()
        packets = []
        synthetic_pcm = b"\x00\x01" * 480
        successor_pcm = b"\x00\x02" * 480
        source = None

        async def peer(socket):
            start = json.loads(await socket.recv())
            packets.append([])
            connection_packets = packets[-1]
            session_number = len(packets)
            await starts.put((socket, start))
            await socket.send(json.dumps({
                "type": "session.started",
                "session": {"id": f"offline-{session_number}", **start["session"]},
            }))
            async for payload in socket:
                packet = json.loads(payload)
                connection_packets.append(packet)
                if packet["type"] == "session.close":
                    await socket.send(json.dumps({"type": "session.closed"}))
                if packet["type"] == "session.input_audio.append":
                    await capture_bytes.put(base64.b64decode(packet["audio"], validate=True))
                    await socket.send(json.dumps({
                        "type": "session.output_audio.delta",
                        "delta": base64.b64encode(synthetic_pcm if session_number == 1 else successor_pcm).decode(),
                    }))

        contracts = Contracts()
        playback = PlaybackProbe(contracts)
        accepted = contracts.fixture("host-forwards-exact-text-after-storing-it")
        accepted["seq"] = 1
        accepted["payload"]["text"] = EXACT_TEXT
        session = accepted["session"]
        old_ledger = SessionLedger(contracts, session)
        call = contracts.fixture("latest-is-total-not-page-size")
        reply = {
            "v": 1, "callId": call["callId"], "ok": False,
            "error": {"code": "ACCESS_DENIED", "message": "Zugriff fehlt", "recovery": "none"},
        }
        completed = events.DelegationMetadata(id="completed-read", target="client")
        outstanding = events.DelegationMetadata(id="old-in-flight", target="client")

        async with serve(peer, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            llm = OfflineBackend()
            worker_backend = BackendLLMWorker(llm=llm, name="offline-probe")
            ingress = ExactWorkerIngress(worker_backend)
            live = make_live(
                contracts, config(contracts), endpoint=f"ws://127.0.0.1:{port}", backend=worker_backend,
            )

            @live.event_handler("on_session_started")
            async def started(_service, resource):
                nonlocal source
                source = object()
                await ready.put((source, resource))

            @live.event_handler("on_before_push_frame")
            async def pushed(_service, frame):
                if isinstance(frame, SpeechOutputAudioRawFrame):
                    await audio_frames.put((source, frame))

            worker = PipelineWorker(Pipeline([live]))

            @worker.event_handler("on_job_update")
            async def job_update(_worker, message):
                if message.update.get("type") == "attached":
                    await attached.put(message.job_id)

            seed_observed = asyncio.Event()
            seed_frame = None

            @live.event_handler("on_after_process_frame")
            async def frame_processed(_service, frame):
                if frame is seed_frame:
                    seed_observed.set()

            runner = WorkerRunner(handle_sigint=False)
            await runner.add_workers(worker)
            running = asyncio.create_task(runner.run())
            try:
                async with asyncio.timeout(12):
                    await worker.queue_frame(LLMContextFrame(LLMContext()))
                    old_peer, first_start = await starts.get()
                    old_source, first_ready = await ready.get()
                    old_attach = await attached.get()
                    self.assertEqual(first_start["type"], "session.start")
                    self.assertEqual(first_ready.model, "gpt-live-1")
                    self.assertIs(first_start["session"]["store"], False)
                    playback.provider_source = old_source

                    proof, echo = await old_ledger.accept_text(accepted, ingress.apply)
                    observed = await llm.received.get()
                    self.assertEqual(observed[-1], {"role": "user", "content": EXACT_TEXT})
                    self.assertEqual(proof["payload"]["messageId"], accepted["payload"]["messageId"])
                    self.assertEqual(echo["payload"]["inputId"], accepted["payload"]["inputId"])
                    self.assertEqual(echo["payload"]["text"], EXACT_TEXT)
                    read = delegation_read_context(old_ledger, session, completed, [], call, reply)
                    self.assertEqual(read["inputs"], [proof["payload"]["messageId"]])

                    await worker.queue_frame(InputAudioRawFrame(synthetic_pcm, 24000, 1))
                    self.assertEqual(await capture_bytes.get(), synthetic_pcm)
                    callback_source, output = await audio_frames.get()
                    self.assertEqual((output.audio, output.sample_rate, output.num_channels), (
                        synthetic_pcm, 24000, 1,
                    ))
                    self.assertTrue(playback.enqueue(callback_source, 0, output.audio))

                    # Retain a captured callback from the old connection and deliberately
                    # deliver it only after the successor starts.
                    for _ in range(10):
                        await worker.queue_frame(InputAudioRawFrame(synthetic_pcm * 2, 48000, 1))
                    converted = await capture_bytes.get()
                    self.assertGreater(len(converted), 0)
                    self.assertEqual(len(converted) % 2, 0)
                    await old_peer.send(json.dumps({
                        "type": "session.input_transcript.delta", "delta": "Run the retirement fixture.",
                        "start_ms": 10, "end_ms": 90, "event_id": "retirement-transcript",
                    }))
                    await old_peer.send(json.dumps({
                        "type": "session.delegation.created", "delegation": outstanding.model_dump(),
                        "offset_ms": 90,
                    }))
                    delegated = await llm.received.get()
                    self.assertEqual(delegated[-2]["content"], EXACT_TEXT)
                    self.assertIn("retirement fixture", delegated[-1]["content"])
                    self.assertTrue(worker_backend.working)
                    with self.assertRaisesRegex(Rejected, "APPLICATION_UNKNOWN"):
                        await ingress.apply("this probe cannot submit while the backend is busy")

                    playback.advance({"kind": "advanceEpoch", "direction": "playback", "streamEpoch": 1})
                    self.assertIsNone(playback.drain_one())
                    old_ledger.close()
                    successor = SessionLedger(contracts, session, confirmed_checkpoint(old_ledger.state()))
                    seed_frame = LLMContextFrame(successor.seed_context())
                    await worker.queue_frame(seed_frame)
                    await seed_observed.wait()
                    old_receiver = live._receive_task
                    await live.reset_conversation()
                    await old_peer.wait_closed()
                    self.assertTrue(old_receiver.done())
                    new_peer, next_start = await starts.get()
                    new_source, next_ready = await ready.get()
                    self.assertIsNot(new_peer, old_peer)
                    self.assertNotEqual(first_ready.id, next_ready.id)
                    self.assertIs(next_start["session"]["store"], False)
                    self.assertEqual(next_start["session"]["input"][0]["content"][0]["text"], EXACT_TEXT)
                    self.assertEqual(successor.operations[completed.id], {
                        "callId": call["callId"], "status": "readReplied",
                        "inputMessageIds": [proof["payload"]["messageId"]],
                    })
                    self.assertNotIn(outstanding.id, successor.operations)
                    replay = AsyncMock()
                    self.assertEqual(await successor.accept_text(accepted, replay), ())
                    replay.assert_not_awaited()

                    with self.assertRaisesRegex(Rejected, "SESSION_STALE"):
                        delegation_read_context(old_ledger, session, outstanding, [], call, reply)
                    self.assertFalse(playback.enqueue(callback_source, 0, output.audio))
                    self.assertFalse(playback.enqueue(callback_source, 1, output.audio))
                    self.assertIsNone(playback.drain_one())
                    playback.provider_source = new_source
                    self.assertFalse(playback.enqueue(callback_source, 1, output.audio))
                    await new_peer.send(json.dumps({
                        "type": "session.output_audio.delta",
                        "delta": base64.b64encode(successor_pcm).decode(),
                    }))
                    while True:
                        callback_source, output = await audio_frames.get()
                        if playback.enqueue(callback_source, 1 if callback_source is new_source else 0, output.audio):
                            break
                    header, pcm = decode_audio(contracts, playback.drain_one())
                    self.assertEqual((header["streamEpoch"], header["sampleOffset"], pcm), (1, "0", successor_pcm))

                    # Release the synthetic backend even if stock cancellation
                    # dropped its attachment before stopping inference.
                    llm.release_delegation.set()
                    self.assertEqual(await llm.delegation_outcome.get(), "cancelled")
                    self.assertNotEqual(old_attach, await attached.get())
            finally:
                llm.release_delegation.set()
                async with asyncio.timeout(10):
                    await worker.end(reason="offline observation finished")
                    await running
            self.assertIsNone(live._websocket)
            self.assertIsNone(live._backend_session_task)

        self.assertEqual(set(server.connections), set())
        self.assertEqual(
            [packet for packet in packets[1] if packet["type"] in {
                "session.commentary.append", "session.thinking.append",
            }],
            [],
        )
        self.assertEqual(asyncio.all_tasks() - active_tasks, set())
        self.assertEqual(BLOCKED_DESTINATIONS[initial_blocked:], [])
        # Positive assertion of the pinned package defect. The preceding
        # settlement assertions must pass independently of this native error.
        self.assertTrue(errors, "revisit the shutdown compatibility gate if this release changes")
        for record in errors:
            self.assertEqual(record["name"], "pipecat.bus.bus")
            self.assertIn("BusJobCancelMessage", record["message"])
            self.assertIs(record["exception"].type, RuntimeError)
            self.assertIn("no active job", str(record["exception"].value))


if __name__ == "__main__":
    unittest.main()
