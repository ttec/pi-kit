import argparse
import asyncio
import importlib
import json
import logging
import os
import sys
import threading


async def main(profiles, pairing_pipe):
    from .sidecar import EchoSidecar

    stop = asyncio.Event()
    if pairing_pipe is not None:
        loop = asyncio.get_running_loop()

        def wait_for_owner():
            # Electron never sends data. EOF also stops the sidecar if the desktop crashes.
            os.read(sys.stdin.fileno(), 1)
            loop.call_soon_threadsafe(stop.set)

        threading.Thread(target=wait_for_owner, daemon=True).start()

    sidecar = EchoSidecar(profiles=profiles)
    try:
        pairing = json.dumps(await sidecar.start())
        if pairing_pipe is None:
            print(pairing, flush=True)
        else:
            print(pairing, file=pairing_pipe, flush=True)
            pairing_pipe.close()
        await stop.wait()
    finally:
        await sidecar.close()


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--profiles", action="store_true", help="Enable installed conversation profiles.")
    parser.add_argument("--managed", action="store_true", help=argparse.SUPPRESS)
    options = parser.parse_args()
    pairing_pipe = None
    if options.managed:
        # Save the inherited pairing pipe before importing SDKs. Discard ordinary and native stdout.
        stdout = sys.stdout.fileno()
        pairing_pipe = os.fdopen(os.dup(stdout), "w", encoding="utf-8")
        with open(os.devnull, "w") as sink:
            os.dup2(sink.fileno(), stdout)
    try:
        if options.profiles:
            # Provider and SDK diagnostics may include prompts, audio or credentials.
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
        asyncio.run(main(options.profiles, pairing_pipe))
    except KeyboardInterrupt:
        pass
    finally:
        if pairing_pipe is not None:
            pairing_pipe.close()


if __name__ == "__main__":
    run()
