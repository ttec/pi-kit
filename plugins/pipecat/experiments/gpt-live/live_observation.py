"""Prepare a pinned native startup for a test-only loopback peer."""

import json


LOOPBACK_APPROVAL = object()
MODEL = "gpt-live-1"
VOICE = "marin"
INSTRUCTIONS = "Use English for the conversation."
SEED = " \t Preserve A0042, ä and 🐝.\n\u00a0"


class LaunchDenied(RuntimeError):
    """The preparation boundary refused an observation or startup payload."""


def launch_external(*, approval=None):
    """Deny even a populated approval while external launch is disabled."""
    raise LaunchDenied("EXTERNAL_LAUNCH_DISABLED")


class SessionGate:
    """Track the two disposable attempts without dialing, sending or waiting."""

    def __init__(self, clock):
        from pipecat.services.openai.live import events
        from websockets.protocol import State

        self._clock = clock
        self._events = events
        self._open = State.OPEN
        self._closed = State.CLOSED
        self._phase = "idle"
        self._generation = 0
        self._started_at = None
        self._socket = None
        self._previous_socket = None
        self._tasks = ()
        self._previous_tasks = ()
        self._startup_id = None
        self._previous_startup_id = None
        self._session_id = None
        self._previous_session_id = None
        self._close_request = None
        self.hard_stop_required = False

    def begin_attempt(self):
        if self.poll() not in ("idle", "settled") or self._generation == 2:
            raise LaunchDenied("ATTEMPT_UNAVAILABLE")
        self._generation += 1
        self._started_at = self._clock()
        self._phase = "starting"
        self._previous_socket = self._socket
        self._socket = None
        self._previous_tasks = self._tasks
        self._tasks = ()
        self._previous_startup_id = self._startup_id
        self._startup_id = None
        self._previous_session_id = self._session_id
        self._session_id = None
        self._close_request = None
        return self._generation

    def bind(self, generation, socket, *, receiver, worker, backend):
        tasks = (receiver, worker, backend)
        if (self.poll() != "starting" or generation != self._generation or self._socket is not None
                or socket is None or socket is self._previous_socket or socket.state is not self._open
                or len({id(task) for task in tasks}) != 3
                or any(task is None or task.done() for task in tasks)
                or any(task is previous for task in tasks for previous in self._previous_tasks)):
            raise LaunchDenied("ATTEMPT_OWNER_UNAVAILABLE")
        self._socket, self._tasks = socket, tasks

    def _owns(self, generation, socket):
        return self._socket is not None and socket is self._socket and generation == self._generation

    def startup_sent(self, generation, socket, event_id):
        if (self.poll() != "starting" or not self._owns(generation, socket)
                or self._startup_id is not None or not isinstance(event_id, str) or not event_id
                or event_id == self._previous_startup_id):
            raise LaunchDenied("STARTUP_SEND_UNAVAILABLE")
        self._startup_id = event_id

    def allows_work(self, generation, socket):
        return self.poll() == "ready" and self._owns(generation, socket)

    def request_close(self, generation, socket):
        if self.poll() not in ("ready", "draining") or not self._owns(generation, socket):
            raise LaunchDenied("CLOSE_UNAVAILABLE")
        self._phase = "sending_close"
        self._close_request = self._events.SessionCloseEvent()
        return self._close_request

    def close_sent(self, generation, socket, request):
        if (self.poll() != "sending_close" or not self._owns(generation, socket)
                or request is not self._close_request):
            raise LaunchDenied("CLOSE_SEND_UNAVAILABLE")
        self._phase = "awaiting_close"

    def fail(self, generation):
        if generation == self._generation and self.poll() not in ("idle", "settled"):
            self._phase = "unknown"

    def observe(self, generation, socket, message):
        phase = self.poll()
        if not self._owns(generation, socket) or phase in ("unknown", "settled"):
            return
        try:
            event = self._events.parse_server_event(message)
        except ValueError:
            self._phase = "unknown"
            return

        if isinstance(event, self._events.SessionStartedEvent):
            session = event.session
            if (phase != "starting" or self._startup_id is None or session.model != MODEL
                    or not session.id or not session.id.strip()
                    or session.id == self._previous_session_id
                    or event.client_event_id != self._startup_id):
                self._phase = "unknown"
                return
            self._session_id = session.id
            self._phase = "ready"
        elif isinstance(event, self._events.SessionClosedEvent):
            # A frame buffered before the send completes cannot prove close
            # ordering without the unique request ID.
            if (phase != "awaiting_close" or event.session is None or event.session.id != self._session_id
                    or event.client_event_id != self._close_request.event_id):
                self._phase = "unknown"
                return
            self._phase = "retiring"
        elif isinstance(event, self._events.ErrorEvent):
            self._phase = "unknown"

    def poll(self):
        if self._phase in ("idle", "settled"):
            return self._phase
        elapsed = self._clock() - self._started_at
        if elapsed >= 60:
            self.hard_stop_required = True
        if elapsed >= 55 or (self._phase == "starting" and elapsed >= 8):
            self._phase = "unknown"
        for task in self._tasks:
            if task.done() and (task.cancelled() or task.exception() is not None):
                self._phase = "unknown"
        if self._phase == "unknown":
            return self._phase
        if self._phase == "ready" and elapsed >= 45:
            self._phase = "draining"
        if self._socket is not None and self._socket.state is not self._open:
            if self._phase != "retiring":
                self._phase = "unknown"
            elif self._socket.state is self._closed and all(task.done() for task in self._tasks):
                self._phase = "settled"
        return self._phase


async def prepare_loopback_startup(*, approval=None, store=None):
    if approval is not LOOPBACK_APPROVAL:
        raise LaunchDenied("LOOPBACK_APPROVAL_REQUIRED")
    if store is not None and type(store) is not bool:
        raise LaunchDenied("STARTUP_STORE_FALSE_REQUIRED")

    from pipecat.processors.aggregators.llm_context import LLMContext
    from pipecat.services.openai.live.llm import ClientDelegation, OpenAILiveLLMService

    expected_session = {
        "model": MODEL,
        "instructions": INSTRUCTIONS,
        "audio": {"output": {"voice": VOICE}},
        "delegation": {"type": "client"},
        "input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": SEED}]}],
        "store": False,
    }

    class StartupStagingService(OpenAILiveLLMService):
        payload = None

        async def _connect(self):
            launch_external()

        async def send_client_event(self, event):
            payload = event.to_payload()
            if self.payload is not None or payload["type"] != "session.start":
                raise LaunchDenied("INVALID_STARTUP_EVENT")
            if payload["session"].get("store") is not False:
                raise LaunchDenied("STARTUP_STORE_FALSE_REQUIRED")
            if payload["session"] != expected_session:
                raise LaunchDenied("INVALID_STARTUP_EVENT")
            self.payload = json.dumps(payload).encode("utf-8")

    service = StartupStagingService(
        api_key="offline-staging-sentinel",
        base_url="ws://127.0.0.1:1",
        settings=OpenAILiveLLMService.Settings(
            model=MODEL, voice=VOICE, system_instruction=INSTRUCTIONS, store=store,
        ),
        delegation=ClientDelegation(backend="offline-staging"),
    )
    await service._handle_context(LLMContext([{"role": "user", "content": SEED}]))
    if service.payload is None:
        raise LaunchDenied("INVALID_STARTUP_EVENT")
    return service.payload


if __name__ == "__main__":
    try:
        launch_external()
    except LaunchDenied as error:
        raise SystemExit(str(error)) from None
