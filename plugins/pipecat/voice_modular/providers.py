"""Build the configured provider stages for one authorized modular session."""

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager, suppress

from voice_transport.work_actions import WorkActionLLM


@asynccontextmanager
async def open_services(config, api_key):
    """Use a validated canonical configuration and an explicitly resolved credential."""
    if not isinstance(api_key, str) or not api_key.strip():
        raise ValueError("Provider credential unavailable.")

    from openai import AsyncOpenAI, DefaultAsyncHttpxClient
    from pipecat.audio.utils import pcm_to_wav
    from pipecat.frames.frames import TTSAudioRawFrame
    from pipecat.services.openai.llm import OpenAILLMService
    from pipecat.services.openai.stt import OpenAISTTService
    from pipecat.services.openai.tts import OpenAITTSService
    from pipecat.transcriptions.language import Language

    base_url = "https://api.openai.com/v1"
    fixed = config["fixedConfig"]
    mutable = config["mutableConfig"]
    language = Language(mutable["language"])

    async with AsyncExitStack() as stack:
        stt_http, llm_http, tts_http = [
            await stack.enter_async_context(
                DefaultAsyncHttpxClient(trust_env=False, follow_redirects=False, timeout=20)
            )
            for _ in range(3)
        ]

        class SessionLLM(WorkActionLLM, OpenAILLMService):
            def create_client(self, **_kwargs):
                return AsyncOpenAI(api_key=api_key, base_url=base_url, http_client=llm_http)

        class BoundedTTS(OpenAITTSService):
            def __init__(self, **kwargs):
                super().__init__(**kwargs)
                self._output_ready = asyncio.Condition()
                self._output_bytes = 0
                self._output_frames = {}
            @property
            def chunk_size(self):
                # 50 ms of 24 kHz PCM16. The provider can hold one chunk while
                # waiting for at most 150 ms already admitted to the pipeline.
                return 2_400

            async def append_to_audio_context(self, context_id, frame):
                if not isinstance(frame, TTSAudioRawFrame):
                    return await super().append_to_audio_context(context_id, frame)
                size = len(frame.audio)
                if size > self.chunk_size:
                    raise RuntimeError("Unsupported provider PCM block size.")
                async with self._output_ready:
                    await self._output_ready.wait_for(lambda: self._output_bytes + size <= 7_200)
                    if not self.audio_context_available(context_id) and context_id != self._turn_context_id:
                        return
                    self._output_frames[frame.id] = (context_id, size)
                    self._output_bytes += size
                try:
                    await super().append_to_audio_context(context_id, frame)
                except BaseException:
                    await self.release_audio(frame.id)
                    raise

            async def release_audio(self, frame_id):
                async with self._output_ready:
                    owned = self._output_frames.pop(frame_id, None)
                    if owned is not None:
                        self._output_bytes -= owned[1]
                        self._output_ready.notify_all()

            async def on_audio_context_interrupted(self, context_id):
                for frame_id, (owner, _) in list(self._output_frames.items()):
                    if owner == context_id:
                        await self.release_audio(frame_id)
                await super().on_audio_context_interrupted(context_id)

        class BoundedSTT(OpenAISTTService):
            def __init__(self, **kwargs):
                super().__init__(**kwargs)
                # One queued utterance and one in-flight transcription.
                self._segment_queue = asyncio.Queue(maxsize=1)
                self.start_caption_segment = None
                self._caption_segment = None
                self._caption_offset = 0
                self._caption_task = None

            async def _handle_user_started_speaking(self, frame):
                await super()._handle_user_started_speaking(frame)
                self._caption_segment = self.start_caption_segment() if self.start_caption_segment else None
                self._caption_offset = len(self._audio_buffer)

            async def _handle_user_stopped_speaking(self, frame):
                await self.stop_caption()
                await super()._handle_user_stopped_speaking(frame)

            async def stop_caption(self):
                self._caption_segment = None
                if self._caption_task is not None:
                    self._caption_task.cancel()
                    with suppress(asyncio.CancelledError):
                        await self._caption_task
                    self._caption_task = None

            async def stop(self, frame):
                await self.stop_caption()
                await super().stop(frame)

            async def cancel(self, frame):
                await self.stop_caption()
                await super().cancel(frame)

            async def _caption_clip(self, clip, update):
                try:
                    async with asyncio.timeout(2.5):
                        result = await self._transcribe(pcm_to_wav(clip, self.sample_rate))
                    if update is self._caption_segment and result.text.strip():
                        update(result.text.strip())
                except Exception:
                    # Provisional text must not stop or supply input to the speech pipeline.
                    pass

            async def process_audio_frame(self, frame, direction):
                max_utterance_bytes = self.sample_rate * 2 * 30
                if len(self._audio_buffer) + len(frame.audio) > max_utterance_bytes:
                    self._audio_buffer.clear()
                    raise RuntimeError("The speech segment exceeded 30 seconds.")
                await super().process_audio_frame(frame, direction)
                if not self._user_speaking or self._caption_segment is None:
                    return
                if self._caption_task is not None and not self._caption_task.done():
                    return
                # Send each second of speech at most once provisionally. The
                # independent canonical segment still determines the final text.
                end = self._caption_offset + self.sample_rate * 2
                if len(self._audio_buffer) >= end:
                    clip = bytes(self._audio_buffer[self._caption_offset:end])
                    self._caption_offset = end
                    self._caption_task = asyncio.create_task(self._caption_clip(clip, self._caption_segment))

        stt = BoundedSTT(
            api_key=api_key,
            base_url=base_url,
            http_client=stt_http,
            settings=OpenAISTTService.Settings(model=fixed["stt"]["model"], language=language),
        )
        model = fixed["llm"]["model"]
        extra = {"reasoning_effort": "none"} if model == "gpt-6-luna" else {}
        llm = SessionLLM(settings=OpenAILLMService.Settings(model=model, extra=extra, max_completion_tokens=1024))
        tts = BoundedTTS(
            api_key=api_key,
            base_url=base_url,
            http_client=tts_http,
            settings=OpenAITTSService.Settings(
                model=fixed["tts"]["model"], voice=mutable["voice"], language=language,
            ),
        )
        yield stt, llm, tts
