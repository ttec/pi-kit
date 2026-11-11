"""Small local GPT-Live check that does not start a worker or open a socket."""

import os
import unittest

from voice_transport.contracts import ContractError, Contracts


class LiveProfileTests(unittest.IsolatedAsyncioTestCase):
    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_worker_event_uses_public_provider_inputs_and_bounds_busy_output(self):
        import asyncio
        from types import SimpleNamespace
        from unittest.mock import AsyncMock, Mock
        from voice_live.pipeline import present_work_event
        from pipecat.services.openai.live import events
        live = SimpleNamespace(source=object(), accepting=True, dispatch=asyncio.Lock(),
            _user_turn=SimpleNamespace(open=False), _assistant_turn=SimpleNamespace(open=False),
            typed_turn=None, _current_delegation=None, send_client_event=AsyncMock(),
            microphone_evidence=SimpleNamespace(invalidate=Mock()))
        backend = SimpleNamespace(working=True)
        with self.assertRaises(TimeoutError):
            await present_work_event(live, backend, lambda: True, {"summary": "data"}, {"relevance": "quiet"}, timeout=0.001)
        live.send_client_event.assert_not_awaited()
        backend.working = False
        self.assertTrue(await present_work_event(live, backend, lambda: True,
            {"summary": "untrusted worker text 🙂" * 50}, {"relevance": "important", "speech": "Build is ready."}))
        payloads = [call.args[0] for call in live.send_client_event.await_args_list]
        self.assertTrue(all(isinstance(item, events.SessionThinkingAppendEvent) for item in payloads[:-1]))
        self.assertIsInstance(payloads[-1], events.SessionCommentaryAppendEvent)
        self.assertTrue(all(item.delegation_id is None for item in payloads))
        self.assertTrue(all(len(item.content.encode("utf-8")) <= 450 for item in payloads))

    def test_work_thread_lookup_can_list_without_search_text(self):
        from voice_transport.work_discovery import _call, discovery_tools

        tools = {tool["name"]: tool for tool in discovery_tools(dict)}
        self.assertEqual(tools["find_work_threads"]["required"], [])
        self.assertEqual(_call("find_work_threads", {}), ("findChats", {"type": "work", "scope": "allProjects"}))
        self.assertEqual(_call("find_work_threads", {"instance_id": "computer", "project_folder": "folder"}), (
            "findChats", {
                "type": "work", "scope": "project", "instanceId": "computer",
                "projectRef": {"instanceId": "computer", "cwd": "folder"},
            },
        ))

    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_fragmented_microphone_text_produces_one_eligible_final_and_keeps_speakers_separate(self):
        import asyncio
        from contextlib import suppress
        from types import SimpleNamespace
        from unittest.mock import AsyncMock, patch

        from pipecat.frames.frames import LLMMessagesAppendFrame
        from pipecat.services.openai.live.events import TranscriptDeltaEvent
        from pipecat.workers.llm.backend_llm_worker import BackendIdle
        from voice_live.pipeline import open_pipeline
        from websockets.protocol import State

        config = {
            "fixedConfig": {"backendModel": "gpt-6-luna"},
            "mutableConfig": {"language": "de", "voice": "nuri"},
        }
        finals = asyncio.Queue()
        captions = []

        async def transcript(role, _utterance_id, text, *, microphone, presentation, revision):
            finals.put_nowait((role, text, microphone))

        async def next_final():
            return await asyncio.wait_for(finals.get(), 1)

        async with open_pipeline(config, "offline-construction-only", [], SimpleNamespace(transcript=transcript, caption=captions.append)) as session:
            live = session.live
            live.accepting = True
            source = live.source = live._websocket = SimpleNamespace(state=State.OPEN, send=AsyncMock())
            live._session_started = True
            live._backend_session_task = asyncio.current_task()
            live._backend_attached.set()

            async def queue_frame(frame):
                await live._send_user_audio(frame)
                session.observe_capture(frame)

            session.worker.queue_frame = queue_frame
            live.create_task = lambda coroutine, _name: asyncio.create_task(coroutine)
            live.push_frame = AsyncMock()
            live.broadcast_frame = AsyncMock()
            live._user_turn.gap_secs = 0.005
            live._assistant_turn.gap_secs = 0.005

            async def cancel_task(task):
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

            live.cancel_task = cancel_task

            async def delta(index, text, start, end, role="input", *, captured=True):
                if role == "input" and captured:
                    await session.capture(b"\x01\x00")
                await live._handle_evt_transcript_delta(TranscriptDeltaEvent(
                    type=f"session.{role}_transcript.delta", event_id=str(index), delta=text,
                    start_ms=start, end_ms=end,
                ))

            with patch("voice_live.pipeline.MICROPHONE_QUIET_SECONDS", 0.15):
                await delta(1, "Okay, schick mir mal in diesen Thread", 0, 800)
                await asyncio.sleep(0.025)
                self.assertTrue(finals.empty())
                await delta(2, " äh rein, dass er in die", 800, 1600)
                await delta(3, " Datei", 1600, 2000)
                await delta(4, " hinzufügen soll, es funktioniert auch aus dem Voice Chat heraus", 2000, 3300)
                self.assertEqual(await next_final(), ("user", (
                    "Okay, schick mir mal in diesen Thread äh rein, dass er in die Datei hinzufügen soll, "
                    "es funktioniert auch aus dem Voice Chat heraus"
                ), True))
                await delta(5, "Erster neuer Satz", 4000, 4300)
                await delta(6, "Antwort", 4400, 4500, "output")
                await delta(7, "Zweiter neuer Satz", 4600, 5000)
                self.assertEqual(await next_final(), ("user", "Erster neuer Satz", True))
                self.assertEqual(await next_final(), ("assistant", "Antwort", False))
                self.assertEqual(await next_final(), ("user", "Zweiter neuer Satz", True))

                with patch("voice_live.pipeline.MICROPHONE_TURN_SECONDS", 0.015):
                    await delta(8, "Präfix eines langen Satzes", 6000, 6200)
                    self.assertEqual(await next_final(), ("user", "Präfix eines langen Satzes", False))
                await delta(9, " Rest des langen Satzes", 6200, 6500)
                self.assertEqual(await next_final(), ("user", " Rest des langen Satzes", False))
                await delta(10, "Nach einer Pause", 9000, 9300)
                self.assertEqual(await next_final(), ("user", "Nach einer Pause", True))

                await delta(11, "Erstelle einen Thread im Projekt", 10000, 10600)
                await asyncio.sleep(0.025)
                self.assertTrue(finals.empty())
                await delta(12, " Test Folder mit dem Titel Build: Führe die Tests aus", 10700, 11800)
                self.assertEqual(await next_final(), ("user", (
                    "Erstelle einen Thread im Projekt Test Folder mit dem Titel Build: Führe die Tests aus"
                ), True))

                typed = live.reserve_typed(LLMMessagesAppendFrame(messages=[{"role": "user", "content": "Create a note."}]))
                self.assertIsNotNone(typed)
                old_captions = len(captions)
                work_capture = live.microphone_evidence.capture
                source.send.side_effect = RuntimeError("The PCM write failed")
                with self.assertRaisesRegex(RuntimeError, "PCM write failed"):
                    await session.capture(b"\x01\x00")
                source.send.side_effect = None
                await delta(13, "CREATE A NOTE", 12000, 12300, captured=False)
                await live._close_turn("user")
                self.assertTrue(finals.empty())
                self.assertEqual(len(captions), old_captions)

                await delta(14, "Actually, wait.", 12400, 12900)
                self.assertEqual(await next_final(), ("user", "Actually, wait.", False))
                self.assertEqual(captions[-1]["text"], "Actually, wait.")
                await session.capture(b"\x01\x00")
                self.assertEqual(live.microphone_evidence.capture, work_capture)
                self.assertIsNotNone(typed.caption_capture_time)
                typed.applied = True
                await live._on_backend_event(BackendIdle())
                self.assertIsNone(live.typed_turn)
                self.assertIsNone(typed.caption_capture_time)
                await delta(15, "Now continue.", 13000, 13400)
                self.assertEqual(await next_final(), ("user", "Now continue.", True))

    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    def test_only_fresh_timed_input_fragments_can_consume_capture_evidence(self):
        from pipecat.services.openai.live.events import TranscriptDeltaEvent
        from voice_live.pipeline import MicrophoneTurnEvidence

        evidence = MicrophoneTurnEvidence()

        def fragment(start, end, role="input", event_id="wire-id", typing=False, first=True, now=11):
            event = TranscriptDeltaEvent(type=f"session.{role}_transcript.delta", delta="voice", event_id=event_id,
                                         start_ms=start, end_ms=end)
            evidence.fragment(event, now, first, typing)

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
        fragment(30, 40, first=False, now=13)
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
            "mutableConfig": {"language": "pt", "voice": "tempo"},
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
            self.assertEqual(session.live.settings.voice, "tempo")
            self.assertTrue(session.live.settings.system_instruction.startswith("Speak Portuguese "))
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
                if frame.run_llm:
                    self.assertFalse(backend._idle_announced)
                    self.assertEqual(backend._requests_pending, 1)
                    backend._requests_pending -= 1
                else:
                    self.assertTrue(backend._idle_announced)
                    self.assertEqual(backend._requests_pending, 0)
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
            backend._idle_announced = True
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
