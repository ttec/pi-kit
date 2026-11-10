"""Exercise the startup-only preparation in a guarded child process."""

import asyncio
import ctypes
from ipaddress import ip_address
import json
from pathlib import Path
import runpy
import socket
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


class LiveObservationProbe(unittest.TestCase):
    def test_guarded_startup_and_launch_denial(self):
        # The existing guard registers module cleanup. Isolate it so these
        # tests do not install or remove another test module's guard.
        environment = {}
        if sys.platform == "win32":
            # Winsock needs SystemRoot. Obtain it from Windows without
            # copying or reading the parent's environment.
            root = ctypes.create_unicode_buffer(32768)
            length = ctypes.windll.kernel32.GetSystemWindowsDirectoryW(root, len(root))
            self.assertGreater(length, 0)
            self.assertLess(length, len(root))
            environment["SystemRoot"] = root.value
        completed = subprocess.run(
            [sys.executable, "-B", "-X", "utf8", str(Path(__file__).resolve()), "--guarded-startup"],
            env=environment, capture_output=True, text=True, encoding="utf-8", timeout=30,
        )
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)


def run_guarded_startup():
    original_connect = socket.socket.connect
    unexpected_dial = Mock(side_effect=AssertionError("non-loopback reached the underlying dial"))

    def sentinel_connect(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6) and not ip_address(address[0]).is_loopback:
            return unexpected_dial(sock, address)
        return original_connect(sock, address)

    sentinel_patch = patch.object(socket.socket, "connect", sentinel_connect)
    sentinel_patch.start()
    unittest.addModuleCleanup(sentinel_patch.stop)
    try:
        # Install the existing pre-import guard over the sentinel before any
        # SDK import or loop creation in the isolated child.
        from test_profile_probe import BLOCKED_DESTINATIONS

        asyncio.run(
            guarded_startup(BLOCKED_DESTINATIONS, unexpected_dial),
            loop_factory=asyncio.SelectorEventLoop,
        )
    finally:
        unittest.doModuleCleanups()


async def guarded_startup(blocked_destinations, unexpected_dial):
    from live_observation import (
        LOOPBACK_APPROVAL, SEED, LaunchDenied, SessionGate, launch_external, prepare_loopback_startup,
    )
    from profile_probe import loopback_port
    from websockets.asyncio.client import connect
    from websockets.asyncio.server import ServerConnection, serve
    from websockets.frames import Frame, Opcode

    checks = unittest.TestCase()
    loop = asyncio.get_running_loop()
    checks.assertIsInstance(loop, asyncio.SelectorEventLoop)
    checks.assertEqual(blocked_destinations, [])
    reserved_address = "192.0.2.1"
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as candidate:
        candidate.setblocking(False)
        with checks.assertRaisesRegex(OSError, "offline probe blocked a non-loopback destination"):
            await loop.sock_connect(candidate, (reserved_address, 443))
    checks.assertEqual(blocked_destinations, [reserved_address])
    unexpected_dial.assert_not_called()
    check_session_gate(checks, loop)

    resolver = Mock(side_effect=AssertionError("external credential resolution"))
    approval = {
        "runId": "fixture-run", "project": "fixture-project", "credentialSlot": "fixture-slot",
        "model": "gpt-live-1", "endpoint": "wss://api.openai.com/v1/live/sessions",
        "backend": "offline-staging", "usageControl": "fixture-control", "timeWindow": [0, 60],
        "attemptSlots": 2, "resolver": resolver,
    }
    with (
        patch("socket.getaddrinfo") as dns,
        patch("socket.socket.connect") as dial,
        patch("socket.socket.connect_ex") as dial_ex,
    ):
        for inputs in ({}, {"approval": approval}, {"approval": LOOPBACK_APPROVAL}):
            with checks.assertRaisesRegex(LaunchDenied, "EXTERNAL_LAUNCH_DISABLED"):
                launch_external(**inputs)
        with checks.assertRaisesRegex(SystemExit, "EXTERNAL_LAUNCH_DISABLED"):
            runpy.run_module("live_observation", run_name="__main__")
        resolver.assert_not_called()
        dns.assert_not_called()
        dial.assert_not_called()
        dial_ex.assert_not_called()

    class LoopbackConnect(connect):
        def process_redirect(self, error):
            return error

    class ObservedConnection(ServerConnection):
        def process_event(self, event):
            if isinstance(event, Frame) and event.opcode in (Opcode.TEXT, Opcode.BINARY, Opcode.CONT):
                frames.append((event.opcode, bytes(event.data), event.fin))
            super().process_event(event)

    frames = []
    received = asyncio.Queue()
    connector = Mock(wraps=LoopbackConnect)

    async def peer(socket):
        startup = await socket.recv()
        await received.put(startup)
        await socket.send(json.dumps({
            "type": "session.started", "client_event_id": json.loads(startup)["event_id"],
            "session": {"id": "loopback-session", "model": "gpt-live-1"},
        }))
        close = json.loads(await socket.recv())
        checks.assertEqual(close["type"], "session.close")
        await socket.send(json.dumps({
            "type": "session.closed", "client_event_id": close["event_id"],
            "session": {"id": "loopback-session"},
        }))
        await socket.wait_closed()

    async def send_fixture(endpoint, **inputs):
        port = loopback_port(endpoint)
        payload = await prepare_loopback_startup(**inputs)
        gate = SessionGate(loop.time)
        generation = gate.begin_attempt()
        receiver, worker, backend = (loop.create_future() for _ in range(3))
        async with connector(endpoint, proxy=None, host="127.0.0.1", port=port) as connection:
            gate.bind(generation, connection, receiver=receiver, worker=worker, backend=backend)
            await connection.send(payload, text=True)
            gate.startup_sent(generation, connection, json.loads(payload)["event_id"])
            checks.assertEqual(await received.get(), payload.decode("utf-8"))
            checks.assertFalse(gate.allows_work(generation, connection))
            gate.observe(generation, connection, await connection.recv())
            checks.assertTrue(gate.allows_work(generation, connection))
            close = gate.request_close(generation, connection)
            await connection.send(json.dumps(close.to_payload()))
            gate.close_sent(generation, connection, close)
            gate.observe(generation, connection, await connection.recv())
            checks.assertEqual(gate.poll(), "retiring")
        for task in (receiver, worker, backend):
            task.set_result(None)
        checks.assertEqual(gate.poll(), "settled")
        return payload

    active_tasks = asyncio.all_tasks()
    async with asyncio.timeout(8):
        async with serve(peer, "127.0.0.1", 0, create_connection=ObservedConnection) as server:
            endpoint = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
            for inputs, error in (
                ({"store": False}, "LOOPBACK_APPROVAL_REQUIRED"),
                ({"approval": approval, "store": False}, "LOOPBACK_APPROVAL_REQUIRED"),
                ({"approval": LOOPBACK_APPROVAL}, "STARTUP_STORE_FALSE_REQUIRED"),
                ({"approval": LOOPBACK_APPROVAL, "store": True}, "STARTUP_STORE_FALSE_REQUIRED"),
                ({"approval": LOOPBACK_APPROVAL, "store": 0}, "STARTUP_STORE_FALSE_REQUIRED"),
            ):
                with checks.subTest(inputs=inputs, error=error):
                    with checks.assertRaisesRegex(LaunchDenied, error):
                        await send_fixture(endpoint, **inputs)
            connector.assert_not_called()
            checks.assertEqual(frames, [])

            payload = await send_fixture(endpoint, approval=LOOPBACK_APPROVAL, store=False)
            connector.assert_called_once()
            checks.assertEqual(frames[0], (Opcode.TEXT, payload, True))
            checks.assertEqual(len(frames), 2)
            opcode, close_bytes, final = frames[1]
            checks.assertEqual((opcode, json.loads(close_bytes)["type"], final), (Opcode.TEXT, "session.close", True))
            event = json.loads(payload)
            checks.assertEqual(event["type"], "session.start")
            checks.assertEqual(event["session"]["model"], "gpt-live-1")
            checks.assertIs(event["session"]["store"], False)
            checks.assertEqual(event["session"]["input"][0]["content"][0]["text"], SEED)

    checks.assertEqual(set(server.connections), set())
    checks.assertEqual(asyncio.all_tasks() - active_tasks, set())
    checks.assertEqual(blocked_destinations, [reserved_address])
    unexpected_dial.assert_not_called()


def check_session_gate(checks, loop):
    from live_observation import LaunchDenied, SessionGate
    from websockets.protocol import State

    clock = Mock(return_value=0)
    started = {
        "type": "session.started", "client_event_id": "fixture-start-1",
        "session": {"id": "opaque A", "model": "gpt-live-1"},
    }
    closed = {"type": "session.closed", "session": {"id": "opaque A"}}

    def bind(gate, *, sent=True):
        generation = gate.begin_attempt()
        socket = SimpleNamespace(state=State.OPEN)
        receiver, worker, backend = (loop.create_future() for _ in range(3))
        gate.bind(generation, socket, receiver=receiver, worker=worker, backend=backend)
        if sent:
            gate.startup_sent(generation, socket, f"fixture-start-{generation}")
        return generation, socket, (receiver, worker, backend)

    def assert_stopped(gate):
        checks.assertEqual(gate.poll(), "unknown")
        with checks.assertRaisesRegex(LaunchDenied, "ATTEMPT_UNAVAILABLE"):
            gate.begin_attempt()

    gate = SessionGate(clock)
    generation, socket, _ = bind(gate, sent=False)
    gate.observe(generation, socket, json.dumps(started))
    assert_stopped(gate)

    gate = SessionGate(clock)
    generation = gate.begin_attempt()
    socket = SimpleNamespace(state=State.OPEN)
    receiver, worker, backend = (loop.create_future() for _ in range(3))
    receiver.set_result(None)
    with checks.assertRaisesRegex(LaunchDenied, "ATTEMPT_OWNER_UNAVAILABLE"):
        gate.bind(generation, socket, receiver=receiver, worker=worker, backend=backend)

    for bad in (
        {**started, "session": None},
        {**started, "session": {"id": "opaque A"}},
        {**started, "session": {"model": "gpt-live-1"}},
        {**started, "session": {"id": "opaque A", "model": "other-model"}},
        {"type": "session.started", "session": started["session"]},
        {**started, "client_event_id": "another-start"},
    ):
        with checks.subTest(start=bad):
            gate = SessionGate(clock)
            generation, socket, _ = bind(gate)
            gate.observe(generation, socket, json.dumps(bad))
            checks.assertFalse(gate.allows_work(generation, socket))
            assert_stopped(gate)

    gate = SessionGate(clock)
    generation, socket, _ = bind(gate)
    gate.observe(generation + 1, socket, json.dumps(started))
    gate.observe(generation, SimpleNamespace(state=State.OPEN), json.dumps(started))
    checks.assertFalse(gate.allows_work(generation, socket))
    clock.return_value = 8
    gate.observe(generation, socket, json.dumps(started))
    assert_stopped(gate)

    clock.return_value = 0
    for message, send_close, echo_request in (
        (closed, False, True),
        ({"type": "session.closed"}, True, True),
        ({"type": "session.closed", "session": {}}, True, True),
        ({"type": "session.closed", "session": {"id": "opaque B"}}, True, True),
        ({**closed, "client_event_id": "wrong-close"}, True, False),
        (closed, True, False),
        (None, True, False),
    ):
        with checks.subTest(close=message, send_close=send_close):
            gate = SessionGate(clock)
            generation, socket, tasks = bind(gate)
            gate.observe(generation, socket, json.dumps(started))
            request = gate.request_close(generation, socket)
            if send_close:
                gate.close_sent(generation, socket, request)
            if message is not None:
                if echo_request:
                    message = {**message, "client_event_id": request.event_id}
                gate.observe(generation, socket, json.dumps(message))
                assert_stopped(gate)
            socket.state = State.CLOSED
            for task in tasks:
                task.set_result(None)
            assert_stopped(gate)

    gate = SessionGate(clock)
    first, socket, (receiver, worker, backend) = bind(gate)
    gate.observe(first, socket, json.dumps(started))
    clock.return_value = 44
    checks.assertTrue(gate.allows_work(first, socket))
    clock.return_value = 45
    checks.assertFalse(gate.allows_work(first, socket))
    close = gate.request_close(first, socket)
    with checks.assertRaisesRegex(LaunchDenied, "CLOSE_UNAVAILABLE"):
        gate.request_close(first, socket)
    gate.close_sent(first, socket, close)
    gate.observe(first, SimpleNamespace(state=State.OPEN), json.dumps(closed))
    gate.observe(first + 1, socket, json.dumps(closed))
    checks.assertEqual(gate.poll(), "awaiting_close")
    gate.observe(first, socket, json.dumps({**closed, "client_event_id": close.event_id}))
    for task in (receiver, worker):
        task.set_result(None)
    socket.state = State.CLOSED
    checks.assertEqual(gate.poll(), "retiring")
    with checks.assertRaisesRegex(LaunchDenied, "ATTEMPT_UNAVAILABLE"):
        gate.begin_attempt()
    backend.set_result(None)
    clock.return_value = 54
    checks.assertEqual(gate.poll(), "settled")
    second = gate.begin_attempt()
    next_socket = SimpleNamespace(state=State.OPEN)
    next_receiver, next_worker, next_backend = (loop.create_future() for _ in range(3))
    socket.state = State.OPEN
    with checks.assertRaisesRegex(LaunchDenied, "ATTEMPT_OWNER_UNAVAILABLE"):
        gate.bind(second, socket, receiver=next_receiver, worker=next_worker, backend=next_backend)
    with checks.assertRaisesRegex(LaunchDenied, "ATTEMPT_OWNER_UNAVAILABLE"):
        gate.bind(second, next_socket, receiver=receiver, worker=next_worker, backend=next_backend)
    gate.bind(second, next_socket, receiver=next_receiver, worker=next_worker, backend=next_backend)
    with checks.assertRaisesRegex(LaunchDenied, "STARTUP_SEND_UNAVAILABLE"):
        gate.startup_sent(second, next_socket, started["client_event_id"])
    gate.startup_sent(second, next_socket, "fixture-start-2")
    checks.assertEqual(second, 2)
    gate.observe(first, socket, json.dumps(closed))
    checks.assertEqual(gate.poll(), "starting")
    next_session = {"id": "opaque B", "model": "gpt-live-1"}
    gate.observe(second, next_socket, json.dumps({
        **started, "session": next_session, "client_event_id": "fixture-start-2",
    }))
    next_close = gate.request_close(second, next_socket)
    gate.close_sent(second, next_socket, next_close)
    gate.observe(second, next_socket, json.dumps({
        **closed, "session": next_session, "client_event_id": next_close.event_id,
    }))
    for task in (next_receiver, next_worker, next_backend):
        task.set_result(None)
    checks.assertEqual(gate.poll(), "retiring")
    next_socket.state = State.CLOSED
    checks.assertEqual(gate.poll(), "settled")
    with checks.assertRaisesRegex(LaunchDenied, "ATTEMPT_UNAVAILABLE"):
        gate.begin_attempt()

    clock.return_value = 0
    gate = SessionGate(clock)
    generation, socket, tasks = bind(gate)
    gate.observe(generation, socket, json.dumps(started))
    close = gate.request_close(generation, socket)
    gate.close_sent(generation, socket, close)
    gate.observe(generation, socket, json.dumps({**closed, "client_event_id": close.event_id}))
    socket.state = State.CLOSED
    for task in tasks[:2]:
        task.set_result(None)
    clock.return_value = 55
    assert_stopped(gate)
    checks.assertFalse(gate.hard_stop_required)
    clock.return_value = 60
    assert_stopped(gate)
    checks.assertTrue(gate.hard_stop_required)
    tasks[2].set_result(None)
    assert_stopped(gate)

    clock.return_value = 0
    gate = SessionGate(clock)
    generation = gate.begin_attempt()
    gate.fail(generation)
    assert_stopped(gate)

    gate = SessionGate(clock)
    generation, socket, (receiver, worker, backend) = bind(gate)
    gate.observe(generation, socket, json.dumps(started))
    close = gate.request_close(generation, socket)
    gate.close_sent(generation, socket, close)
    gate.observe(generation, socket, json.dumps({**closed, "client_event_id": close.event_id}))
    socket.state = State.CLOSED
    receiver.set_result(None)
    worker.set_result(None)
    backend.cancel()
    assert_stopped(gate)

    for cancellation in (False, True):
        with checks.subTest(task_cancelled=cancellation):
            gate = SessionGate(clock)
            generation, socket, (receiver, worker, _) = bind(gate)
            gate.observe(generation, socket, json.dumps(started))
            checks.assertTrue(gate.allows_work(generation, socket))
            if cancellation:
                receiver.cancel()
            else:
                worker.set_exception(RuntimeError("synthetic worker failure"))
            checks.assertIs(socket.state, State.OPEN)
            checks.assertFalse(gate.allows_work(generation, socket))
            assert_stopped(gate)


if __name__ == "__main__":
    if sys.argv[1:] == ["--guarded-startup"]:
        run_guarded_startup()
    else:
        unittest.main()
