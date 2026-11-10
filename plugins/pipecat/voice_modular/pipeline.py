"""Assemble the modular voice pipeline independently of its local transport."""

import asyncio
from contextlib import asynccontextmanager
from hashlib import sha256
from uuid import uuid4

from .providers import open_services


AUDIO_RATE = 24000
STT_RATE = 16000


class ModularPipeline:
    def __init__(self, worker, resampler, audio_frame, text_frame, interrupt_frame):
        self.worker = worker
        self._resampler = resampler
        self._audio_frame = audio_frame
        self._text_frame = text_frame
        self._interrupt_frame = interrupt_frame
        self._capture = None
        self._input_lock = asyncio.Lock()
        self._applied = {}
        self._pending = None
        self._retired = False

    @property
    def active(self):
        return not self._retired

    def retire(self):
        self._retired = True
        if self._pending is not None:
            self._pending[1].cancel()
        if self._capture is not None:
            self._capture[1].cancel()
        self._applied.clear()

    def require_current(self):
        if self._retired:
            raise RuntimeError("Modular pipeline retired.")

    async def capture(self, pcm):
        self.require_current()
        audio = await self._resampler.resample(pcm, AUDIO_RATE, STT_RATE)
        self.require_current()
        if audio:
            frame = self._audio_frame(audio=audio, sample_rate=STT_RATE, num_channels=1)
            consumed = asyncio.get_running_loop().create_future()
            self._capture = (frame.id, consumed)
            try:
                await self.worker.queue_frame(frame)
                await consumed
            finally:
                self._capture = None

    def observe_capture(self, frame):
        if self._capture is not None:
            frame_id, consumed = self._capture
            if frame.id == frame_id and not consumed.done():
                consumed.set_result(None)

    async def interrupt(self):
        self.require_current()
        await self.worker.queue_frame(self._interrupt_frame())

    async def input(self, receipt):
        """Return after the exact host-accepted text has reached the user aggregator."""
        async with self._input_lock:
            self.require_current()
            input_id = receipt["inputId"]
            text = receipt["text"]
            context_only = receipt.get("contextOnly", False)
            identity = (
                receipt["messageId"], receipt["historySeq"], sha256(text.encode("utf-8")).digest(), context_only,
            )
            if input_id in self._applied:
                if self._applied[input_id] != identity:
                    raise RuntimeError("Typed input identity conflict.")
                return
            frame = self._text_frame(messages=[{"role": "user", "content": text}], run_llm=not context_only)
            applied = asyncio.get_running_loop().create_future()
            self._pending = (frame, applied)
            try:
                await self.worker.queue_frame(frame)
                if not await applied:
                    self.retire()
                    return False
                self.require_current()
                self._applied[input_id] = identity
            except BaseException:
                # A cancelled append can already have affected context. Do not replay it.
                self.retire()
                raise
            finally:
                self._pending = None

    def observe_user_frame(self, frame, messages):
        if self._pending is None:
            return
        pending, applied = self._pending
        if frame is pending and not applied.done():
            applied.set_result(bool(messages and messages[-1] is frame.messages[0]))


@asynccontextmanager
async def open_pipeline(config, api_key, messages, events):
    """Build a worker from confirmed context. The session owner runs and drains it."""
    from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
    from voice_transport.work_discovery import discovery_tools, register_discovery
    from voice_transport.work_feedback import WORK_COMMAND_HELP, register_work_updates, work_feedback_speech
    from pipecat.audio.utils import create_stream_resampler
    from pipecat.audio.vad.silero import SileroVADAnalyzer
    from pipecat.frames.frames import (
        InputAudioRawFrame,
        InterruptionFrame,
        LLMFullResponseEndFrame,
        LLMFullResponseStartFrame,
        LLMMessagesAppendFrame,
        TTSAudioRawFrame,
        TTSSpeakFrame,
        TTSStoppedFrame,
    )
    from pipecat.pipeline.pipeline import Pipeline
    from pipecat.pipeline.worker import PipelineParams, PipelineWorker
    from pipecat.processors.aggregators.llm_context import LLMContext
    from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
    from pipecat.processors.audio.vad_processor import VADProcessor
    from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

    user_speaking = responding = False

    class Playback(FrameProcessor):
        exact_audio = None

        async def process_frame(self, frame, direction):
            nonlocal responding
            await super().process_frame(frame, direction)
            if direction is FrameDirection.DOWNSTREAM and session.active:
                if isinstance(frame, TTSAudioRawFrame):
                    if frame.sample_rate != AUDIO_RATE or frame.num_channels != 1:
                        raise RuntimeError("Unsupported modular playback format.")
                    try:
                        sent = await events.audio(frame.audio)
                        if tts.readback_context and frame.context_id == tts.readback_context[0]:
                            if self.exact_audio is None:
                                self.exact_audio = (frame.context_id, bool(sent))
                            elif not sent:
                                self.exact_audio = (frame.context_id, False)
                    finally:
                        await tts.release_audio(frame.id)
                elif isinstance(frame, LLMFullResponseStartFrame):
                    responding = True
                elif isinstance(frame, (LLMFullResponseEndFrame, TTSStoppedFrame)):
                    if isinstance(frame, LLMFullResponseEndFrame):
                        responding = False
                    ended = await events.segment_end()
                    if isinstance(frame, TTSStoppedFrame) and tts.readback_context and frame.context_id == tts.readback_context[0]:
                        context, readback = tts.readback_context
                        tts.readback_context = None
                        if not readback.done():
                            readback.set_result(bool(ended) and self.exact_audio == (context, True))
                        self.exact_audio = None
                elif isinstance(frame, InterruptionFrame):
                    responding = False
                    if tts.readback_context:
                        _, readback = tts.readback_context
                        tts.readback_context = None
                        if not readback.done():
                            readback.set_result(False)
                    self.exact_audio = None
                    await events.interrupt()
            await self.push_frame(frame, direction)

    async with open_services(config, api_key) as (stt, llm, tts):
        history = FunctionSchema(
            name="get_voice_history",
            description="Read up to ten recent visible messages from this voice conversation.",
            properties={},
            required=[],
        )

        work_history = FunctionSchema(
            name="get_current_work_history",
            description="Read up to ten recent visible messages from the selected work chat.",
            properties={},
            required=[],
        )

        async def send_history(params, read, messages_only=False):
            try:
                reply = await read(10)
                if not reply["ok"]:
                    result = {"error": reply["error"]["code"]}
                elif messages_only:
                    result = [
                        {"role": item["role"], "text": item["text"]}
                        for item in reply["result"]["items"]
                        if item["type"] == "message"
                    ]
                else:
                    result = reply["result"]["items"]
            except (TimeoutError, ValueError):
                result = {"error": "HISTORY_UNAVAILABLE"}
            await params.result_callback(result)

        async def read_history(params):
            await send_history(params, events.latest_history)

        async def read_work_history(params):
            await send_history(params, events.latest_work_history, messages_only=True)

        llm.register_function(history.name, read_history)
        llm.register_function(work_history.name, read_work_history)
        register_discovery(llm, events, lambda: session if session.active else None)
        updates = register_work_updates(llm, FunctionSchema, events)
        tools = [history, work_history, updates, *discovery_tools(FunctionSchema)]
        user, assistant = LLMContextAggregatorPair(LLMContext(
            messages=[{"role": "system", "content": WORK_COMMAND_HELP}, *messages], tools=tools,
        ))
        vad = VADProcessor(vad_analyzer=SileroVADAnalyzer(sample_rate=STT_RATE))
        worker = PipelineWorker(
            Pipeline([vad, stt, user, llm, tts, Playback(), assistant]),
            params=PipelineParams(audio_in_sample_rate=STT_RATE, audio_out_sample_rate=AUDIO_RATE),
            cancel_on_idle_timeout=False,
            enable_rtvi=False,
        )
        session = ModularPipeline(
            worker, create_stream_resampler(), InputAudioRawFrame, LLMMessagesAppendFrame, InterruptionFrame,
        )

        feedback_client = llm.create_client()
        model = config["fixedConfig"]["llm"]["model"]
        language = {"de": "German", "en": "English"}[config["mutableConfig"]["language"]]

        async def work_feedback(feedback, context):
            text = await work_feedback_speech(feedback_client, model, language, feedback, context)
            if not text:
                return
            while user_speaking or responding or events.segment_active or session._pending is not None:
                session.require_current()
                await asyncio.sleep(0.05)
            session.require_current()
            # Speak via TTS without appending a user turn or invoking conversation tools.
            frame = TTSSpeakFrame(text=text, append_to_context=False)
            if feedback.get("readbackId"):
                sent = asyncio.get_running_loop().create_future()
                frame.metadata["pi-kit-readback"] = sent
                await worker.queue_frame(frame)
                return await sent
            await worker.queue_frame(frame)
            await asyncio.sleep(0.75)

        session.work_feedback = work_feedback

        @stt.event_handler("on_after_process_frame")
        async def capture_consumed(_processor, frame):
            session.observe_capture(frame)

        @user.event_handler("on_after_process_frame")
        async def observed(processor, frame):
            session.observe_user_frame(frame, processor.context.messages)

        @user.event_handler("on_user_turn_message_added")
        async def user_message(_processor, message):
            if message.content and session.active:
                # Pipecat emits this for aggregated TranscriptionFrames, not LLMMessagesAppendFrame.
                await events.transcript("user", str(uuid4()), message.content, microphone=True)

        @user.event_handler("on_user_turn_started")
        async def user_started(_processor, _strategy):
            nonlocal user_speaking
            user_speaking = True

        @user.event_handler("on_user_turn_stopped")
        async def user_stopped(_processor, _strategy, _message):
            nonlocal user_speaking
            user_speaking = False

        @assistant.event_handler("on_assistant_turn_stopped")
        async def assistant_message(_processor, message):
            if message.content and not message.interrupted and session.active:
                await events.transcript("assistant", str(uuid4()), message.content)

        @worker.event_handler("on_pipeline_error")
        async def failed(_worker, _frame):
            if session.active:
                session.retire()
                await events.failed()

        try:
            yield session
        finally:
            session.retire()
