"""Exercise the pinned Realtime WebSocket service without network or credentials."""

import asyncio
import base64
import json
import os
import unittest
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4


class FakeSocket:
    def __init__(self):
        self.incoming = asyncio.Queue()
        self.outgoing = asyncio.Queue()
        self.closed = False

    def __aiter__(self):
        return self

    async def __anext__(self):
        value = await self.incoming.get()
        if value is None:
            raise StopAsyncIteration
        return json.dumps(value)

    async def send(self, message):
        self.outgoing.put_nowait(json.loads(message))

    async def close(self):
        self.closed = True
        self.incoming.put_nowait(None)

    def emit(self, kind, **fields):
        self.incoming.put_nowait({"type": kind, "event_id": uuid4().hex, **fields})

    async def expect(self, kind):
        message = await asyncio.wait_for(self.outgoing.get(), 3)
        if message["type"] != kind:
            raise AssertionError(f"Expected {kind}, received {message['type']}")
        return message


def config(**settings):
    return {
        "fixedConfig": {"model": "gpt-realtime-2.1", "credentialSlot": "openai"},
        "mutableConfig": {
            "voice": "marin", "language": "de", "transcriptionModel": "gpt-transcribe",
            "noiseReduction": "off", "maxOutputTokens": "inf", "turnDetection": "semantic_vad",
            "semanticVadEagerness": "auto", "serverVadThreshold": 0.5, "serverVadPrefixPaddingMs": 300,
            "serverVadSilenceDurationMs": 500, "serverVadIdleTimeoutMs": None,
            **settings,
        },
    }


def callbacks():
    return SimpleNamespace(
        ready=True, ending=False, transcript=AsyncMock(), caption=Mock(),
        audio=AsyncMock(), interrupt=AsyncMock(), segment_end=AsyncMock(), failed=AsyncMock(),
        interrupt_work_action=AsyncMock(), current=Mock(), work_action=AsyncMock(return_value={"status": "done"}),
    )


@asynccontextmanager
async def opened(options=None, history=None, **pipeline_options):
    from pipecat.workers.runner import WorkerRunner
    from voice_realtime.pipeline import open_pipeline

    socket = FakeSocket()
    sink = callbacks()
    connect = AsyncMock(return_value=socket)
    path = "pipecat.services.openai.realtime.llm.websocket_connect"
    with patch(path, connect):
        async with open_pipeline(options or config(), "offline-fake-key", history or [], sink, **pipeline_options) as pipeline:
            runner = WorkerRunner(handle_sigint=False, handle_sigterm=False)
            await runner.add_workers(pipeline.worker)
            task = asyncio.create_task(runner.run())
            try:
                socket.emit("session.created", session={"id": "session_1"})
                update = await socket.expect("session.update")
                socket.emit("session.updated", session={"id": "session_1"})
                await asyncio.wait_for(pipeline.start(), 3)
                yield pipeline, socket, sink, connect, update
            finally:
                pipeline.retire()
                await runner.cancel()
                await asyncio.wait_for(task, 3)


def response_created(socket, request, response_id):
    socket.emit(
        "response.created",
        response={"id": response_id, "status": "in_progress", "metadata": request["response"]["metadata"]},
    )


def function_item(call_id, arguments):
    return {
        "id": "item_" + call_id, "type": "function_call", "status": "completed",
        "call_id": call_id, "name": "createWorkThread", "arguments": json.dumps(arguments),
    }


@unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
class RealtimeProfileTests(unittest.IsolatedAsyncioTestCase):
    async def test_manual_work_target_is_context_without_a_spoken_turn(self):
        async with opened() as (pipeline, socket, sink, _, _):
            await pipeline.work_target_changed({"title": "Tool Calling Test", "project": "Testfolder", "origin": "ui"})
            message = await socket.expect("conversation.item.create")
            self.assertEqual(message["item"]["role"], "system")
            self.assertIn("Tool Calling Test", message["item"]["content"][0]["text"])
            self.assertTrue(socket.outgoing.empty())
            sink.work_action.assert_not_awaited()

    async def test_work_result_speaks_without_granting_tool_authority(self):
        async with opened() as (pipeline, socket, sink, _, _):
            feedback = {"status": "completed", "title": "Test", "summary": "Die Datei ist vorhanden."}
            decision = await pipeline.interpret_work_event(feedback, [])
            update = asyncio.create_task(pipeline.present_work_event({"feedback": feedback}, decision))
            request = await socket.expect("response.create")
            self.assertEqual(request["response"]["tool_choice"], "none")
            self.assertIn(feedback["summary"], request["response"]["instructions"])
            self.assertFalse(update.done())
            response_created(socket, request, "work-result")
            socket.emit("response.output_audio.delta", response_id="work-result", item_id="spoken",
                        output_index=0, content_index=0, delta=base64.b64encode(b"\x01\x00").decode())
            socket.emit("response.done", response={
                "id": "work-result", "status": "completed", "output": [function_item("ignored", {})],
            })
            self.assertTrue(await asyncio.wait_for(update, 3))
            sink.audio.assert_awaited_once_with(b"\x01\x00")
            sink.work_action.assert_not_awaited()

    async def test_wire_settings_history_and_clean_socket_close(self):
        history = [{"role": "user", "content": "Hallo"}, {"role": "assistant", "content": "Willkommen"}]
        async with opened(config(semanticVadEagerness="high"), history) as (pipeline, socket, _sink, connect, update):
            self.assertTrue(pipeline.active)
            self.assertIn("/v1/realtime?model=gpt-realtime-2.1", connect.await_args.kwargs["uri"])
            self.assertEqual(connect.await_args.kwargs["additional_headers"]["Authorization"], "Bearer offline-fake-key")
            session = update["session"]
            self.assertEqual(session["audio"]["input"]["format"], {"type": "audio/pcm", "rate": 24000})
            self.assertEqual(session["audio"]["output"]["format"], {"type": "audio/pcm", "rate": 24000})
            self.assertEqual(session["audio"]["output"]["voice"], "marin")
            self.assertEqual(session["audio"]["input"]["transcription"], {"model": "gpt-transcribe", "language": "de"})
            self.assertIsNone(session["audio"]["input"]["noise_reduction"])
            self.assertEqual(session["max_output_tokens"], "inf")
            self.assertEqual(session["audio"]["input"]["turn_detection"], {
                "type": "semantic_vad", "eagerness": "high", "create_response": False, "interrupt_response": True,
            })
            self.assertIn("createWorkThread", {tool["name"] for tool in session["tools"]})
            tools = {tool["name"]: tool for tool in session["tools"]}
            self.assertIn("getActiveWorkThread", tools)
            target_fields = tools["sendWorkMessage"]["parameters"]["properties"]
            self.assertIn("targetRef", target_fields)
            self.assertEqual(target_fields["question"]["type"], "boolean")
            self.assertNotIn("maxLength", target_fields["question"])
            self.assertFalse({"thread", "project", "targetMode", "evidence"} & target_fields.keys())
            first = await socket.expect("conversation.item.create")
            second = await socket.expect("conversation.item.create")
            self.assertEqual(first["item"]["content"], [{"type": "input_text", "text": "Hallo"}])
            self.assertEqual(second["item"]["content"], [{"type": "output_text", "text": "Willkommen"}])
            self.assertTrue(socket.outgoing.empty())
        self.assertTrue(socket.closed)

        options = config(turnDetection="server_vad", transcriptionModel="gpt-realtime-whisper",
                         noiseReduction="near_field", maxOutputTokens=200, voice="cedar", language="en",
                         serverVadThreshold=0.7, serverVadPrefixPaddingMs=220, serverVadSilenceDurationMs=900,
                         serverVadIdleTimeoutMs=6000)
        async with opened(options) as (_pipeline, _socket, _sink, _connect, update):
            audio = update["session"]["audio"]
            self.assertEqual(audio["input"]["turn_detection"], {
                "type": "server_vad", "threshold": 0.7, "prefix_padding_ms": 220, "silence_duration_ms": 900,
                "idle_timeout_ms": 6000, "create_response": False, "interrupt_response": True,
            })
            self.assertEqual(audio["input"]["transcription"], {"model": "gpt-realtime-whisper", "language": "en"})
            self.assertEqual(audio["input"]["noise_reduction"], {"type": "near_field"})
            self.assertEqual(audio["output"]["voice"], "cedar")
            self.assertEqual(update["session"]["max_output_tokens"], 200)

    async def test_active_thread_read_and_keyed_dispatch_without_name_resolution(self):
        async with opened() as (pipeline, _socket, sink, _connect, _update):
            service = pipeline.service
            ref = {"instanceId": str(uuid4()), "threadId": "work-thread"}
            sink.work_events = AsyncMock(return_value={"targetRef": ref})
            sink.read_work = AsyncMock()
            turn = service.accept_turn("typed", str(uuid4()), "Schick Hallo an Sprachtest", service.input_epoch)
            lookup = await service.dispatch_call("getActiveWorkThread", "{}", turn)
            self.assertEqual(lookup, {"targetRef": ref})
            sink.work_events.assert_awaited_once_with({"op": "activeTarget"})

            args = {"text": "Hallo!"}
            named = await service.dispatch_call("sendWorkMessage", json.dumps({**args, "thread": "Sprachtest"}), turn)
            self.assertEqual(named["reason"], "targetReferenceMismatch")
            sink.work_action.assert_not_awaited()

            keyed = json.dumps({**args, "targetRef": ref})
            self.assertEqual(await service.dispatch_call("sendWorkMessage", keyed, turn), {"status": "done"})
            sink.work_action.assert_awaited_once_with(turn.final.result(), {"name": "sendWorkMessage", **args, "targetRef": ref})
            sink.read_work.assert_not_awaited()
            self.assertEqual(await service.dispatch_call("sendWorkMessage", keyed, turn), {"status": "done"})
            sink.work_action.assert_awaited_once()

    async def test_question_handoff_uses_current_thread_and_accepted_turn(self):
        async with opened() as (pipeline, _socket, sink, _connect, _update):
            service = pipeline.service
            turn = service.accept_turn("typed", str(uuid4()), "Kannst du den Workflow nachschauen lassen?", service.input_epoch)
            invalid = await service.dispatch_call("sendWorkMessage", '{"question":"true"}', turn)
            self.assertEqual(invalid["reason"], "invalidArgumentShape")
            sink.work_action.assert_not_awaited()

            for _ in range(2):
                self.assertEqual(
                    await service.dispatch_call("sendWorkMessage", '{"question":true}', turn),
                    {"status": "done"},
                )
            sink.work_action.assert_awaited_once_with(
                turn.final.result(), {"name": "sendWorkMessage", "question": True},
            )

    async def test_audio_and_typed_identity_and_native_result(self):
        async with opened() as (pipeline, socket, sink, _connect, _update):
            service = pipeline.service
            sink.debug_enabled = True
            sink.debug_step = Mock()
            dispatched = []

            async def handle(params):
                turn = service.work_turn_for_call(params.arguments)
                dispatched.append((turn.final.result(), params.arguments))
                await params.result_callback({"status": "created", "title": "Real outcome"})

            service.native_handlers["createWorkThread"] = handle
            pcm = b"\x01\x00" * 480
            await pipeline.capture(pcm)
            self.assertEqual(base64.b64decode((await socket.expect("input_audio_buffer.append"))["audio"]), pcm)
            socket.emit("input_audio_buffer.speech_started", audio_start_ms=0, item_id="mic_1")
            socket.emit("conversation.item.input_audio_transcription.delta", item_id="mic_1", content_index=0, delta="Erstelle")
            socket.emit("conversation.item.input_audio_transcription.completed", item_id="wrong", content_index=0, transcript="Untrusted")
            socket.emit("conversation.item.input_audio_transcription.completed", item_id="mic_1", content_index=0, transcript="Erstelle ein Thema.")
            socket.emit("input_audio_buffer.committed", item_id="mic_1")
            request = await socket.expect("response.create")
            final = sink.transcript.await_args
            self.assertEqual(final.args[0:1] + final.args[2:], ("user", "Erstelle ein Thema."))
            self.assertTrue(final.kwargs["microphone"])
            self.assertEqual(sink.caption.call_args.args[0]["text"], "Erstelle")

            response_created(socket, request, "response_1")
            socket.emit("response.done", response={"id": "unrelated", "status": "completed", "output": [function_item("wrong", {})]})
            socket.emit(
                "response.function_call_arguments.done", response_id="response_1", item_id="item_call_1",
                output_index=0, call_id="call_1", name="createWorkThread", arguments="{}",
            )
            socket.emit("response.done", response={
                "id": "response_1", "status": "completed", "output": [function_item("call_1", {"evidence": "Erstelle"})],
            })
            output = await socket.expect("conversation.item.create")
            self.assertEqual(dispatched, [({"source": "microphone", "id": final.args[1]}, {"evidence": "Erstelle"})])
            self.assertEqual(output["item"]["call_id"], "call_1")
            self.assertEqual(json.loads(output["item"]["output"]), {"status": "created", "title": "Real outcome"})

            follow = await socket.expect("response.create")
            observed = {step["stage"]: step for _, step in (call.args for call in sink.debug_step.call_args_list)}
            self.assertEqual(json.loads(observed["modelCall"]["json"]), {"evidence": "Erstelle"})
            self.assertEqual(observed["modelCall"]["call"], observed["functionResult"]["call"])
            self.assertEqual(json.loads(observed["functionResult"]["json"]), json.loads(output["item"]["output"]))
            response_created(socket, follow, "follow")
            socket.emit("response.output_audio_transcript.delta", response_id="follow", item_id="assistant_item",
                        output_index=0, content_index=0, delta="Fertig.")
            socket.emit("response.output_audio.delta", response_id="follow", item_id="assistant_item",
                        output_index=0, content_index=0, delta=base64.b64encode(pcm).decode())
            socket.emit("response.done", response={"id": "follow", "status": "completed", "output": [{
                "id": "assistant_item", "type": "message", "role": "assistant",
                "content": [{"type": "output_audio", "transcript": "Fertig."}],
            }]})

            typed = {"inputId": "typed_1", "messageId": "message_1", "historySeq": 7, "text": "Noch ein Thema."}
            applying = asyncio.create_task(pipeline.input(typed))
            await socket.expect("input_audio_buffer.clear")
            sent = await socket.expect("conversation.item.create")
            socket.emit("conversation.item.added", item=sent["item"])
            typed_request = await socket.expect("response.create")
            self.assertTrue(await applying)
            self.assertTrue(await pipeline.input(typed))
            response_created(socket, typed_request, "typed_response")
            socket.emit("response.done", response={
                "id": "typed_response", "status": "completed", "output": [function_item("call_2", {"evidence": "Thema"})],
            })
            await socket.expect("conversation.item.create")
            self.assertEqual(dispatched[1], ({"source": "typed", "id": "typed_1"}, {"evidence": "Thema"}))
            sink.audio.assert_awaited_once_with(pcm)
            sink.segment_end.assert_awaited_once()
            self.assertEqual([call.args[0] for call in sink.transcript.await_args_list], ["user", "assistant"])
            sink.failed.assert_not_awaited()

    async def test_interruption_discards_stale_response_and_function(self):
        async with opened() as (pipeline, socket, sink, _connect, _update):
            handler = AsyncMock()
            pipeline.service.native_handlers["createWorkThread"] = handler
            receipt = {"inputId": "typed_1", "messageId": "msg_1", "historySeq": 1, "text": "Create a topic."}
            sending = asyncio.create_task(pipeline.input(receipt))
            await socket.expect("input_audio_buffer.clear")
            item = (await socket.expect("conversation.item.create"))["item"]
            socket.emit("conversation.item.added", item=item)
            request = await socket.expect("response.create")
            self.assertTrue(await sending)
            response_created(socket, request, "response_1")
            socket.emit("response.output_audio.delta", response_id="response_1", item_id="spoken",
                        output_index=0, content_index=0, delta=base64.b64encode(b"\x01\x00").decode())
            async with asyncio.timeout(3):
                while not sink.audio.await_count:
                    await asyncio.sleep(0)
            await pipeline.interrupt()
            await socket.expect("response.cancel")
            self.assertEqual((await socket.expect("conversation.item.truncate"))["item_id"], "spoken")
            await socket.expect("input_audio_buffer.clear")
            socket.emit("response.done", response={
                "id": "response_1", "status": "completed", "output": [function_item("stale", {})],
            })
            socket.emit("response.output_audio.delta", response_id="response_1", item_id="spoken",
                        output_index=0, content_index=0, delta=base64.b64encode(b"\x01\x00").decode())
            await asyncio.sleep(0.02)
            handler.assert_not_awaited()
            self.assertEqual(sink.audio.await_count, 1)
            self.assertTrue(socket.outgoing.empty())

    async def test_openai_interrupts_generation_and_pi_kit_discards_stale_audio(self):
        for cancellation_first in (False, True):
            with self.subTest(cancellation_first=cancellation_first):
                async with opened() as (pipeline, socket, sink, _connect, _update):
                    service = pipeline.service
                    turn = service.accept_turn("typed", str(uuid4()), "Tell me a story.", service.input_epoch)
                    await service.create_response(turn)
                    response_created(socket, await socket.expect("response.create"), "old_response")
                    audio = {"response_id": "old_response", "item_id": "spoken", "output_index": 0,
                             "content_index": 0, "delta": base64.b64encode(b"\x01\x00").decode()}
                    socket.emit("response.output_audio.delta", **audio)
                    async with asyncio.timeout(3):
                        while not sink.audio.await_count:
                            await asyncio.sleep(0)
                    await pipeline.capture(b"\x01\x00" * 480)
                    await socket.expect("input_audio_buffer.append")
                    cancellation = {"id": "old_response", "status": "cancelled",
                                    "status_details": {"type": "cancelled", "reason": "turn_detected"}}
                    if cancellation_first:
                        socket.emit("response.done", response=cancellation)
                    socket.emit("input_audio_buffer.speech_started", item_id="new_input", audio_start_ms=0)
                    if not cancellation_first:
                        socket.emit("response.done", response=cancellation)
                    socket.emit("response.output_audio.delta", **audio)
                    self.assertEqual((await socket.expect("conversation.item.truncate"))["item_id"], "spoken")
                    async with asyncio.timeout(3):
                        while service.microphone is None:
                            await asyncio.sleep(0)
                    sink.interrupt.assert_awaited()
                    sink.audio.assert_awaited_once()
                    self.assertTrue(socket.outgoing.empty())

    async def test_local_vad_interrupts_without_provider_detection_and_commits_the_utterance(self):
        from pipecat.audio.vad.vad_analyzer import VADState

        async with opened(local_turn_detection=True) as (pipeline, socket, sink, _connect, update):
            self.assertIsNone(update["session"]["audio"]["input"]["turn_detection"])
            service = pipeline.service
            service.local_vad.analyze_audio = AsyncMock(side_effect=[VADState.SPEAKING, VADState.QUIET])
            turn = service.accept_turn("typed", str(uuid4()), "Tell me a story.", service.input_epoch)
            await service.create_response(turn)
            response_created(socket, await socket.expect("response.create"), "old_response")
            async with asyncio.timeout(3):
                while service.response.provider_id is None:
                    await asyncio.sleep(0)
            socket.emit("input_audio_buffer.speech_started", item_id="ignored", audio_start_ms=0)
            playing = asyncio.Event()
            release = asyncio.Event()

            async def pace_audio(_pcm):
                playing.set()
                await release.wait()

            sink.audio.side_effect = pace_audio
            socket.emit("response.output_audio.delta", response_id="old_response", item_id="spoken",
                        output_index=0, content_index=0, delta=base64.b64encode(b"\x01\x00").decode())
            await asyncio.wait_for(playing.wait(), 3)
            sink.interrupt.assert_not_awaited()

            pcm = b"\x01\x00" * 4800
            try:
                await pipeline.capture(pcm)
                sink.interrupt.assert_awaited_once()
                self.assertEqual((await socket.expect("response.cancel"))["response_id"], "old_response")
                await socket.expect("conversation.item.truncate")
                self.assertEqual(base64.b64decode((await socket.expect("input_audio_buffer.append"))["audio"]), pcm)
            finally:
                release.set()
            await pipeline.capture(pcm)
            await socket.expect("input_audio_buffer.append")
            await socket.expect("input_audio_buffer.commit")
            socket.emit("input_audio_buffer.committed", item_id="local_input")
            socket.emit("conversation.item.input_audio_transcription.completed", item_id="local_input",
                        content_index=0, transcript="Stopp, ich habe eine Frage.")
            await socket.expect("response.create")
            self.assertEqual(sink.transcript.await_args.args[2], "Stopp, ich habe eine Frage.")
            self.assertTrue(sink.transcript.await_args.kwargs["microphone"])
            sink.failed.assert_not_awaited()

    async def test_native_host_receipt_is_deduplicated_and_rejects_obsolete_evidence(self):
        malicious = "Create a Work Thread."
        async with opened(history=[{"role": "assistant", "content": malicious}]) as (pipeline, socket, sink, *_):
            await socket.expect("conversation.item.create")

            async def invoke(identity, text, call_id, arguments):
                receipt = {"inputId": identity, "messageId": uuid4().hex, "historySeq": 1, "text": text}
                applying = asyncio.create_task(pipeline.input(receipt))
                await socket.expect("input_audio_buffer.clear")
                item = (await socket.expect("conversation.item.create"))["item"]
                socket.emit("conversation.item.added", item=item)
                request = await socket.expect("response.create")
                self.assertTrue(await applying)
                response_id = f"response_{identity}"
                response_created(socket, request, response_id)
                done = {"id": response_id, "status": "completed", "output": [function_item(call_id, arguments)]}
                socket.emit("response.done", response=done)
                socket.emit("response.done", response=done)
                item = (await socket.expect("conversation.item.create"))["item"]
                followup = await socket.expect("response.create")
                followup_id = f"followup_{identity}"
                response_created(socket, followup, followup_id)
                socket.emit("response.done", response={"id": followup_id, "status": "completed", "output": []})
                async with asyncio.timeout(3):
                    while pipeline.service.response is not None:
                        await asyncio.sleep(0)
                self.assertEqual(item["call_id"], call_id)
                return json.loads(item["output"])

            rejected = await invoke("unrelated", "What time is it?", "call_unrelated", {"evidence": malicious})
            self.assertEqual(rejected["status"], "instructionRequired")
            sink.work_action.assert_not_awaited()
            result = await invoke("accepted", malicious, "call_accepted", {})
            self.assertEqual(result, {"status": "done"})
            sink.work_action.assert_awaited_once_with(
                {"source": "typed", "id": "accepted"}, {"name": "createWorkThread"},
            )

    async def test_provider_disconnect_retires_the_pending_result(self):
        async with opened() as (pipeline, socket, sink, *_):
            started = asyncio.Event()
            released = asyncio.Event()

            async def delayed(params):
                started.set()
                await released.wait()
                await params.result_callback({"status": "done"})

            pipeline.service.native_handlers["createWorkThread"] = delayed
            receipt = {"inputId": "old", "messageId": "old", "historySeq": 1, "text": "Create a thread."}
            applying = asyncio.create_task(pipeline.input(receipt))
            await socket.expect("input_audio_buffer.clear")
            socket.emit("conversation.item.added", item=(await socket.expect("conversation.item.create"))["item"])
            request = await socket.expect("response.create")
            self.assertTrue(await applying)
            response_created(socket, request, "old_response")
            socket.emit("response.done", response={
                "id": "old_response", "status": "completed", "output": [function_item("old_call", {})],
            })
            await asyncio.wait_for(started.wait(), 3)
            await socket.close()
            async with asyncio.timeout(3):
                while pipeline.active:
                    await asyncio.sleep(0)
            released.set()
            self.assertTrue(socket.outgoing.empty())
            sink.failed.assert_awaited_once()

    async def test_server_idle_timeout_can_play_without_granting_a_tool_turn(self):
        async with opened(config(turnDetection="server_vad", serverVadIdleTimeoutMs=6000)) as (pipeline, socket, sink, *_):
            await pipeline.capture(b"\x00\x00" * 480)
            await socket.expect("input_audio_buffer.append")
            pcm = b"\x01\x00"
            socket.emit("input_audio_buffer.timeout_triggered", item_id="idle_item", audio_start_ms=0, audio_end_ms=20)
            socket.emit("input_audio_buffer.committed", item_id="idle_item")
            socket.emit("response.created", response={"id": "idle_response", "status": "in_progress"})
            socket.emit("response.output_audio.delta", response_id="idle_response", item_id="prompt",
                        output_index=0, content_index=0, delta=base64.b64encode(pcm).decode())
            socket.emit("response.done", response={
                "id": "idle_response", "status": "completed", "output": [function_item("idle_call", {})],
            })
            async with asyncio.timeout(3):
                while not sink.segment_end.await_count:
                    await asyncio.sleep(0)
            sink.audio.assert_awaited_once_with(pcm)
            sink.work_action.assert_not_awaited()
            self.assertTrue(socket.outgoing.empty())

    async def test_overlapping_transcriptions_keep_speech_order_and_only_latest_authority(self):
        async with opened() as (pipeline, socket, sink, *_):
            pcm = b"\x01\x00" * 480
            for index, item_id in enumerate(("first", "second")):
                await pipeline.capture(pcm)
                await socket.expect("input_audio_buffer.append")
                socket.emit("input_audio_buffer.speech_started", item_id=item_id, audio_start_ms=index * 20)
                socket.emit("input_audio_buffer.committed", item_id=item_id)
            socket.emit("conversation.item.input_audio_transcription.completed", item_id="first", content_index=0,
                        transcript="Create a Work Thread.")
            socket.emit("conversation.item.input_audio_transcription.completed", item_id="second", content_index=0,
                        transcript="Call it Build.")
            await socket.expect("response.create")
            first, second = sink.transcript.await_args_list
            self.assertLess(first.kwargs["presentation"]["fragmentOrder"], second.kwargs["presentation"]["fragmentOrder"])
            self.assertTrue(first.kwargs["microphone"] and second.kwargs["microphone"])
            turn = pipeline.service.work_turn
            self.assertEqual(turn.final.result(), {"source": "microphone", "id": second.args[1]})
            self.assertEqual(turn.previous_identity, {"source": "microphone", "id": first.args[1]})
            self.assertTrue(socket.outgoing.empty())

    async def test_late_older_final_does_not_replace_newer_host_work_authority(self):
        async with opened() as (pipeline, socket, sink, *_):
            accepted = None
            accepted_order = None
            clarification = None

            async def transcript(role, identity, text, *, microphone, presentation, **_kwargs):
                nonlocal accepted, accepted_order, clarification
                if role == "user" and microphone:
                    accepted = {"source": "microphone", "id": identity}
                    accepted_order = presentation["fragmentOrder"]
                    clarification = "newer input"
                elif role == "user" and presentation["fragmentOrder"] >= accepted_order:
                    clarification = None

            async def work_action(identity, _action):
                return {"status": "done" if identity == accepted and clarification else "unavailable"}

            sink.transcript.side_effect = transcript
            sink.work_action.side_effect = work_action
            for index, item_id in enumerate(("first", "second")):
                await pipeline.capture(b"\x01\x00" * 480)
                await socket.expect("input_audio_buffer.append")
                socket.emit("input_audio_buffer.speech_started", item_id=item_id, audio_start_ms=index * 20)
                socket.emit("input_audio_buffer.committed", item_id=item_id)

            request_text = "Create a Work Thread."
            socket.emit("conversation.item.input_audio_transcription.completed", item_id="second", content_index=0,
                        transcript=request_text)
            request = await socket.expect("response.create")
            socket.emit("conversation.item.input_audio_transcription.completed", item_id="first", content_index=0,
                        transcript="Earlier speech.")
            response_created(socket, request, "newer_response")
            socket.emit("response.done", response={
                "id": "newer_response", "status": "completed",
                "output": [function_item("newer_call", {})],
            })
            output = (await socket.expect("conversation.item.create"))["item"]
            newer, older = sink.transcript.await_args_list
            self.assertTrue(newer.kwargs["microphone"])
            self.assertFalse(older.kwargs["microphone"])
            self.assertLess(older.kwargs["presentation"]["fragmentOrder"], newer.kwargs["presentation"]["fragmentOrder"])
            sink.work_action.assert_awaited_once_with(
                {"source": "microphone", "id": newer.args[1]}, {"name": "createWorkThread"},
            )
            self.assertEqual(json.loads(output["output"]), {"status": "done"})
