"""Build the configured provider stages for one authorized modular session."""

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager


@asynccontextmanager
async def open_services(config, api_key):
    """Use a validated canonical configuration and an explicitly resolved credential."""
    if not isinstance(api_key, str) or not api_key.strip():
        raise ValueError("Provider credential unavailable.")

    from openai import AsyncOpenAI, DefaultAsyncHttpxClient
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

        class SessionLLM(OpenAILLMService):
            def create_client(self, **_kwargs):
                return AsyncOpenAI(api_key=api_key, base_url=base_url, http_client=llm_http)

        class BoundedTTS(OpenAITTSService):
            def __init__(self, **kwargs):
                super().__init__(**kwargs)
                self._output_ready = asyncio.Condition()
                self._output_bytes = 0
                self._output_frames = {}
                self._readback_to_bind = None
                self.readback_context = None

            async def _handle_tts_speak(self, frame):
                # The pinned TTS handler creates a fresh context for this exact frame.
                self._readback_to_bind = frame.metadata.get("pi-kit-readback")
                try:
                    await super()._handle_tts_speak(frame)
                finally:
                    self._readback_to_bind = None

            async def on_turn_context_created(self, context_id):
                if self._readback_to_bind is not None:
                    self.readback_context = (context_id, self._readback_to_bind)
                    self._readback_to_bind = None
                await super().on_turn_context_created(context_id)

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

            async def process_audio_frame(self, frame, direction):
                max_utterance_bytes = self.sample_rate * 2 * 30
                if len(self._audio_buffer) + len(frame.audio) > max_utterance_bytes:
                    self._audio_buffer.clear()
                    raise RuntimeError("The speech segment exceeded 30 seconds.")
                await super().process_audio_frame(frame, direction)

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
