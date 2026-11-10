import argparse
import asyncio
import importlib
import json
import logging
import os

from .sidecar import EchoSidecar


async def main(profiles):
    sidecar = EchoSidecar(profiles=profiles)
    try:
        # Deliberate local setup prompt, printed once to the operator.
        print(json.dumps(await sidecar.start()), flush=True)
        await asyncio.Event().wait()
    finally:
        await sidecar.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--profiles", action="store_true", help="Enable installed conversation profiles.")
    options = parser.parse_args()
    if options.profiles:
        # Provider and SDK diagnostics may include prompts, audio or credentials.
        # Keep only protocol-level generic failure codes in the application.
        logging.disable(logging.CRITICAL)
        os.environ["LOGURU_AUTOINIT"] = "False"
        # Load the installed SDK before the pairing code starts its short lifetime.
        for module in (
            "pipecat.audio.vad.silero",
            "pipecat.services.openai.llm",
            "pipecat.services.openai.stt",
            "pipecat.services.openai.tts",
            "voice_live.pipeline",
        ):
            importlib.import_module(module)
    try:
        asyncio.run(main(options.profiles))
    except KeyboardInterrupt:
        pass
