import asyncio
import io
import os
import unittest
import wave
from types import SimpleNamespace
from unittest.mock import AsyncMock


class ModularProfileTests(unittest.IsolatedAsyncioTestCase):
    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_provisional_stt_sends_disjoint_speech_clips_without_touching_final_stt(self):
        from pipecat.frames.frames import InputAudioRawFrame
        from pipecat.processors.frame_processor import FrameDirection
        from voice_modular.providers import open_services

        config = {"fixedConfig": {
            "stt": {"model": "gpt-4o-mini-transcribe"}, "llm": {"model": "gpt-6-luna"},
            "tts": {"model": "gpt-4o-mini-tts"},
        }, "mutableConfig": {"language": "en", "voice": "alloy"}}
        clips, text = [], []
        release = asyncio.Event()

        async def transcribe(audio):
            with wave.open(io.BytesIO(audio), "rb") as stream:
                clips.append(stream.readframes(stream.getnframes()))
            await release.wait()
            return SimpleNamespace(text=f"clip {len(clips)}")

        async with open_services(config, "offline-construction-only") as (stt, _llm, _tts):
            stt._sample_rate = 16000
            stt._audio_buffer_size_1s = 32000
            stt._transcribe = transcribe
            stt.start_caption_segment = lambda: text.append
            frame = lambda pcm: InputAudioRawFrame(audio=pcm, sample_rate=16000, num_channels=1)
            async def send(pcm):
                await stt.process_audio_frame(frame(pcm), FrameDirection.DOWNSTREAM)
            first, second, later = b"\x01\x00" * 16000, b"\x02\x00" * 16000, b"\x03\x00" * 16000
            await send(bytes(32000))
            self.assertIsNone(stt._caption_task)
            await stt._handle_user_started_speaking(None)
            await send(first)
            await asyncio.sleep(0)
            await send(second)
            self.assertEqual(clips, [first])
            release.set()
            await stt._caption_task
            await send(later)
            await stt._caption_task
            self.assertEqual(clips, [first, second])
            self.assertEqual(text, ["clip 1", "clip 2"])
            self.assertEqual(bytes(stt._audio_buffer), bytes(32000) + first + second + later)

            release.clear()
            await send(later)
            await asyncio.sleep(0)
            await stt.stop_caption()
            self.assertIsNone(stt._caption_task)
            self.assertEqual(text, ["clip 1", "clip 2"])

    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_typed_input_is_applied_once_and_runs_the_model(self):
        from pipecat.frames.frames import LLMMessagesAppendFrame
        from pipecat.processors.aggregators.llm_context import LLMContext
        from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
        from voice_modular.pipeline import ModularPipeline

        context = LLMContext()
        user, _assistant = LLMContextAggregatorPair(context)
        user.push_context_frame = AsyncMock()

        async def queue_frame(frame):
            await user._handle_llm_messages_append(frame)
            session.observe_user_frame(frame, context.messages)

        session = ModularPipeline(SimpleNamespace(queue_frame=queue_frame), None, None, LLMMessagesAppendFrame, None)
        quiet = {"inputId": "quiet", "messageId": "first", "historySeq": 1, "text": "  Do the work.  "}
        await session.input(quiet)
        await session.input(quiet)
        self.assertEqual(context.messages, [{"role": "user", "content": quiet["text"]}])
        user.push_context_frame.assert_awaited_once()
        with self.assertRaisesRegex(RuntimeError, "identity conflict"):
            await session.input({**quiet, "text": "changed"})

        await session.input({"inputId": "chat", "messageId": "second", "historySeq": 2, "text": "How are you?"})
        self.assertEqual(user.push_context_frame.await_count, 2)
        self.assertEqual(context.messages[-1], {"role": "user", "content": "How are you?"})
