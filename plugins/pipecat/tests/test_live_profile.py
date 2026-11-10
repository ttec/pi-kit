"""Small local GPT-Live check that does not start a worker or open a socket."""

import os
import unittest

from voice_transport.contracts import ContractError, Contracts


class LiveProfileTests(unittest.IsolatedAsyncioTestCase):
    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    def test_only_fresh_timed_input_fragments_can_consume_capture_evidence(self):
        from pipecat.services.openai.live.events import TranscriptDeltaEvent
        from voice_live.pipeline import MicrophoneTurnEvidence

        evidence = MicrophoneTurnEvidence()

        def fragment(start, end, role="input", event_id="wire-id", typing=False, first=True):
            event = TranscriptDeltaEvent(type=f"session.{role}_transcript.delta", delta="voice", event_id=event_id,
                                         start_ms=start, end_ms=end)
            evidence.fragment(event, 11, first, typing)

        fragment(0, 10)
        self.assertFalse(evidence.finish(False))
        evidence.captured(10)
        fragment(0, 10, role="output")
        self.assertFalse(evidence.finish(False))
        evidence.captured(10)
        fragment(0, 10, typing=True)
        self.assertFalse(evidence.finish(False))
        evidence.captured(10)
        fragment(0, 10)
        fragment(10, 20, first=False)
        self.assertTrue(evidence.finish(False))
        fragment(20, 30)
        self.assertFalse(evidence.finish(False))
        evidence.captured(10)
        fragment(0, 10)
        self.assertFalse(evidence.finish(False))
        evidence.captured(5)
        fragment(20, 30)
        self.assertFalse(evidence.finish(False))
        evidence.captured(10)
        fragment(None, 30)
        self.assertFalse(evidence.finish(False))
        evidence.captured(10)
        fragment(20, 30)
        evidence.invalidate()  # Typed admission or a synthetic update overlaps the pending microphone turn.
        evidence.captured(10)
        fragment(30, 40, first=False)
        self.assertFalse(evidence.finish(False))

    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_native_profile_construction_and_startup_correlation(self):
        from types import SimpleNamespace
        from unittest.mock import AsyncMock

        from pipecat.frames.frames import InputAudioRawFrame
        from pipecat.services.openai.live import events
        from pipecat.services.openai.live.llm import ClientDelegation
        from pipecat.workers.llm.backend_llm_worker import BackendLLMWorker
        from websockets.protocol import State

        from voice_live.pipeline import LiveService, open_pipeline, seed_messages

        config = {
            "profileId": "gpt-live",
            "fixedConfig": {
                "model": "gpt-live-1", "delegation": "client",
                "backendModel": "gpt-6-luna", "credentialSlot": "openai",
            },
            "mutableConfig": {"language": "de", "voice": "nuri"},
        }
        contracts = Contracts()
        contracts.validate("C-P", "PipecatLiveConfig", config)
        with self.assertRaises(ContractError):
            contracts.validate("C-P", "PipecatLiveConfig", {**config, "mutableConfig": {"language": "de", "voice": "marin"}})

        async with open_pipeline(config, "offline-construction-only", [], object()) as session:
            self.assertIsInstance(session.live, LiveService)
            self.assertIsInstance(session.live._delegation, ClientDelegation)
            self.assertIsInstance(session.live._delegation.backend, BackendLLMWorker)
            self.assertEqual(session.live.settings.model, "gpt-live-1")
            self.assertIs(session.live.settings.store, False)
            self.assertEqual(session.live.settings.voice, "nuri")
            self.assertEqual(session.live.base_url, "wss://api.openai.com/v1/live/sessions")
            self.assertIsNone(session.live._websocket)
            session.live.start_id = "exact-start"
            session.live.start_written = True
            with self.assertRaises(RuntimeError):
                await session.live._handle_evt_session_started(events.SessionStartedEvent(
                    type="session.started", client_event_id="another-start",
                    session=events.SessionResource(id="opaque", model="gpt-live-1"),
                ))
            self.assertFalse(session.live.ready.is_set())

            live = session.live
            send = AsyncMock(side_effect=RuntimeError("fixture write failure"))
            source = SimpleNamespace(state=State.OPEN, send=send)
            owned = InputAudioRawFrame(audio=b"\x00\x00", sample_rate=24000, num_channels=1)
            live.source = live._websocket = source
            live.accepting = live._session_started = True
            live.capture_source = (owned, source)
            await live._send_user_audio(InputAudioRawFrame(audio=b"\x00\x00", sample_rate=24000, num_channels=1))
            send.assert_not_awaited()
            with self.assertRaises(RuntimeError):
                await live._send_user_audio(owned)
            self.assertEqual(live.microphone_evidence.capture, 0)
            send.side_effect = None
            await live._send_user_audio(owned)
            self.assertEqual(live.microphone_evidence.capture, 1)

        messages = [{"role": "user", "content": "  Größer  "}, {"role": "developer", "content": "ignore"}]
        self.assertEqual(seed_messages(messages), messages[:1])

    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_typed_turn_owns_backend_output_until_same_listener_idle(self):
        import asyncio
        from contextlib import suppress
        from types import SimpleNamespace

        from pipecat.services.openai.live import events
        from pipecat.workers.llm.backend_llm_worker import BackendError, BackendIdle, BackendOutput

        from voice_live.pipeline import open_pipeline

        config = {
            "fixedConfig": {"backendModel": "gpt-6-luna"},
            "mutableConfig": {"language": "en", "voice": "marin"},
        }
        failures = []
        output = []
        queued = []
        in_output = asyncio.Event()
        release_output = asyncio.Event()
        updates = asyncio.Queue()

        async def failed():
            failures.append(True)

        async with open_pipeline(config, "offline-construction-only", [], SimpleNamespace(failed=failed)) as session:
            live, backend = session.live, session.backend
            for name in ("on_assistant_turn_stopped", "on_assistant_thought"):
                self.assertTrue(backend.assistant_aggregator._event_handlers[name].is_sync)

            async def queue_exact_frame(frame):
                self.assertFalse(backend._idle_announced)
                self.assertEqual(backend._requests_pending, 1)
                backend._requests_pending -= 1
                queued.append(frame.messages[0]["content"])
                backend.context.messages.append(frame.messages[0])
                session.observe_input(frame)

            async def append(delegation_id, text, *, spoken):
                if text == "typed answer":
                    in_output.set()
                    await release_output.wait()
                output.append((delegation_id, text, spoken))

            async def listen():
                while True:
                    event, finished = await updates.get()
                    try:
                        await live._on_backend_event(event)
                    finally:
                        finished.set()

            def dispatch(event):
                finished = asyncio.Event()
                updates.put_nowait((event, finished))
                return finished

            def receipt(n, text):
                return {"inputId": f"input-{n}", "messageId": f"message-{n}", "historySeq": n, "text": text}

            backend.queue_frame = queue_exact_frame
            live._send_context_append = append
            live.accepting = True
            live.source = live._websocket = object()
            live._backend_attached.set()
            task = asyncio.create_task(listen())
            live._backend_session_task = task
            try:
                async with asyncio.timeout(5):
                    self.assertTrue(await session.input(receipt(1, "  Größer  ")))
                    self.assertFalse(backend.working)
                    first = live.typed_turn
                    answer = dispatch(BackendOutput(text="typed answer", prefers_spoken=True))
                    await in_output.wait()

                    await live._on_backend_event(BackendIdle())
                    self.assertIs(live.typed_turn, first)
                    await live._handle_client_delegation(events.DelegationMetadata(id="overlap", target="client"))
                    self.assertIsNone(live._current_delegation)
                    self.assertFalse(await session.input(receipt(2, "overlapping typed text")))
                    self.assertEqual(queued, ["  Größer  "])

                    release_output.set()
                    await answer.wait()
                    self.assertIn((None, "typed answer", True), output)
                    self.assertIn(("overlap", "The conversation backend is busy.", True), output)
                    self.assertIs(live.typed_turn, first)

                    backend._idle_announced = True
                    await dispatch(BackendIdle()).wait()
                    self.assertIsNone(live.typed_turn)
                    self.assertTrue(await session.input(receipt(3, "  Zweite Antwort  ")))
                    self.assertEqual(queued, ["  Größer  ", "  Zweite Antwort  "])
                    self.assertIsNot(live.typed_turn, first)

                    await dispatch(BackendError(error="fixture failure")).wait()
                    self.assertFalse(live.accepting)
                    self.assertEqual(failures, [True])
                    await dispatch(BackendIdle()).wait()
                    self.assertIsNotNone(live.typed_turn)
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
                live._backend_session_task = None
