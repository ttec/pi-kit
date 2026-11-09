import asyncio
import json

from .sidecar import EchoSidecar


async def main():
    sidecar = EchoSidecar()
    try:
        # Deliberate local setup prompt. The bundle is short lived and never logged by the server.
        print(json.dumps(await sidecar.start()), flush=True)
        await asyncio.Event().wait()
    finally:
        await sidecar.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
