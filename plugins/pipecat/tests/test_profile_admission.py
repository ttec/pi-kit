import asyncio
import hashlib
import hmac
import json
import os
import secrets
import socket
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

from voice_transport.sidecar import EchoSidecar
from voice_transport.contracts import ContractError, Contracts
from voice_transport.profile import ProfileSession

ARTIFACTS = Path(__file__).resolve().parents[3] / "doc" / "voice" / "contracts" / "v1"


class ProfileAdmissionTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_one_late_reply_for_a_timed_out_work_lookup_is_ignored(self):
        class Socket:
            def __init__(self):
                self.incoming = []

            async def __aiter__(self):
                for message in self.incoming:
                    yield json.dumps(message)

            def release(self, _message):
                pass

        socket = Socket()
        sidecar = SimpleNamespace(contracts=Contracts(ARTIFACTS), loop=asyncio.get_running_loop())
        profile = ProfileSession(sidecar, socket, {}, lambda: None)
        profile.ready = True
        profile._send = AsyncMock()
        timeout = asyncio.timeout
        with patch("voice_transport.profile.asyncio.timeout", side_effect=lambda _seconds: timeout(0)):
            with self.assertRaises(TimeoutError):
                await profile.read_work("listInstances", {})

        call = profile._send.await_args.args[0]["call"]
        socket.incoming = [{
            "v": 2, "kind": "workReadReply",
            "reply": {"v": 1, "callId": call["callId"], "ok": True, "result": {"items": []}},
        }]
        await profile._read(None)
        with self.assertRaises(ContractError):
            await profile._read(None)

    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_one_use_profile_proof_ready_and_flush(self):
        os.environ["LOGURU_AUTOINIT"] = "False"
        dial = socket.socket.connect
        lookup = socket.getaddrinfo

        def local_dial(sock, address):
            if sock.family == socket.AF_INET and address[0] != "127.0.0.1":
                raise AssertionError("Profile startup attempted an external connection.")
            return dial(sock, address)

        def local_lookup(host, *args, **kwargs):
            if host != "127.0.0.1":
                raise AssertionError("Profile startup attempted an external lookup.")
            return lookup(host, *args, **kwargs)

        with patch.object(socket.socket, "connect", local_dial), patch.object(socket, "getaddrinfo", local_lookup):
            await self.check_profile()

    async def check_profile(self):
        def new_id():
            return str(uuid.uuid4())

        sidecar = EchoSidecar(profiles=True)
        bundle = await sidecar.start()
        try:
            async with asyncio.timeout(30), connect(bundle["endpoint"], proxy=None) as control:
                await control.send(json.dumps({"kind": "redeemPairingCode", "processStartId": bundle["processStartId"], "code": bundle["code"]}))
                paired = json.loads(await control.recv())
                ref = {"instanceId": new_id(), "voiceChatId": new_id()}
                session = {"voiceChatRef": ref, "sessionId": new_id(), "generation": 1}
                binding = {"paired": paired, "session": session, "profileConnectionId": new_id()}
                grant = secrets.token_hex(32)
                handshake = {"kind": "redeemAudioGrant", "grant": grant}
                await control.send(json.dumps({"kind": "bindProfile", "binding": binding, "handshake": handshake}))
                self.assertEqual(json.loads(await control.recv()), binding)
                endpoint = bundle["endpoint"].replace("/control", "/profile/" + binding["profileConnectionId"])
                async with connect(endpoint, proxy=None) as runtime:
                    nonce = runtime.request.headers["Sec-WebSocket-Key"]
                    payload = "\n".join(("pi-kit:voice-sidecar-profile:v1", endpoint, paired["backendConnectionId"], nonce))
                    expected = hmac.new(bytes.fromhex(grant), payload.encode(), hashlib.sha256).hexdigest()
                    self.assertEqual(runtime.response.headers["x-pi-voice-profile-proof"], expected)
                    await runtime.send(json.dumps(handshake))
                    self.assertEqual(json.loads(await runtime.recv()), binding)
                    with self.assertRaises(InvalidStatus):
                        async with connect(endpoint, proxy=None):
                            self.fail("Consumed profile grant was accepted.")

                    fixtures = json.loads((ARTIFACTS / "fixtures.json").read_bytes())
                    config = next(item["input"] for item in fixtures if item["name"] == "modular-canonical-v1")
                    await runtime.send(json.dumps({
                        "v": 2, "kind": "historySnapshot",
                        "page": {"chatRef": {"type": "voice", **ref}, "snapshotId": new_id(), "items": []},
                    }))
                    await runtime.send(json.dumps({
                        "v": 2, "kind": "start", "session": session, "effectiveConfig": config,
                        "configRevision": 1, "historyHeadSeq": 0, "credential": "offline-placeholder",
                    }))
                    ready = json.loads(await runtime.recv())
                    self.assertEqual(ready["event"]["type"], "pluginReady")
                    self.assertEqual(ready["event"]["session"], session)
                    end = {"callId": new_id(), "endId": new_id(), "writeId": new_id()}
                    await runtime.send(json.dumps({
                        "v": 2, "kind": "flush", **end, "expectedRevision": 0, "throughHistorySeq": 0,
                    }))
                    reply = json.loads(await runtime.recv())
                    self.assertEqual(reply["kind"], "flushed")
                    self.assertEqual(reply["callId"], end["callId"])
                    self.assertEqual(reply["checkpoint"]["writeId"], end["writeId"])
                    self.assertEqual(reply["finish"]["endId"], end["endId"])
                    self.assertEqual(reply["finish"]["lastEventSeq"], ready["event"]["seq"])
        finally:
            await sidecar.close()
