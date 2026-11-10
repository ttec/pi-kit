"""Bounds for the pinned asyncio WebSocket transport, including its native replies."""

import asyncio
from importlib.metadata import version
from inspect import signature

from websockets.asyncio.server import ServerConnection
from websockets.frames import Frame, Opcode

from .contracts import ContractError
from .framing import decode_frame


def require_supported_websocket():
    if version("websockets") != "17.4" or tuple(signature(ServerConnection.process_event).parameters) != ("self", "event"):
        raise ContractError("Unsupported WebSocket adapter.")


class Credit:
    def __init__(self, capacity, rate, clock):
        self.capacity = self.tokens = capacity
        self.rate = rate
        self.clock = clock
        self.last = clock()

    def spend(self, amount):
        now = self.clock()
        self.tokens = min(self.capacity, self.tokens + (now - self.last) * self.rate)
        self.last = now
        if self.tokens < amount:
            raise ContractError("Receive budget exhausted.")
        self.tokens -= amount


class BoundedTransport(asyncio.Transport):
    def __init__(self, raw, limits, clock):
        self.raw = raw
        self.limit = limits["pendingWireBytes"]
        self.native = Credit(limits["messageBurst"], limits["messagesPerSecond"], clock)
        self.retired = False

    def write(self, data):
        if self.is_closing():
            return
        try:
            # 17.4 Protocol.send_frame appends one complete serialized frame to data_to_send.
            # HTTP handshake writes begin with HTTP, never FIN+PONG (0x8a).
            if data and data[0] == 0x8A:
                self.native.spend(1)
            if self.get_write_buffer_size() + len(data) > self.limit:
                raise ContractError("WebSocket write backlog exceeded.")
        except ContractError:
            self.abort()
            return
        self.raw.write(data)

    def close(self):
        self.retired = True
        self.raw.close()

    def abort(self):
        self.retired = True
        self.raw.abort()

    def is_closing(self):
        return self.retired or self.raw.is_closing()

    def get_extra_info(self, name, default=None):
        return self.raw.get_extra_info(name, default)

    def get_write_buffer_size(self):
        return self.raw.get_write_buffer_size()

    def get_write_buffer_limits(self):
        return self.raw.get_write_buffer_limits()

    def set_write_buffer_limits(self, high=None, low=None):
        self.raw.set_write_buffer_limits(high, low)

    def can_write_eof(self):
        return self.raw.can_write_eof()

    def write_eof(self):
        if not self.is_closing():
            self.raw.write_eof()

    def pause_reading(self):
        self.raw.pause_reading()

    def resume_reading(self):
        self.raw.resume_reading()


class AudioOverflow(ContractError):
    """The current physical audio connection exceeded its receive queue."""


class BoundedConnection(ServerConnection):
    def __init__(self, *args, contracts, **kwargs):
        super().__init__(*args, **kwargs)
        self.contracts = contracts
        limits = contracts.audio_limits
        self.limits = limits
        native = limits["nativeControl"]
        self.native = Credit(native["messageBurst"], native["messagesPerSecond"], self.loop.time)
        self.audio_allowed = False
        self.profile = False
        self.admitted = False
        self.overflowed = False
        self.held_samples = 0
        self.held_bytes = 0
        self.held_text = 0
        self.profile_bytes = 0
        self.fragment_type = None
        self.fragment_bytes = 0
        self.fragment_count = 0
        self.binary_fragments = bytearray()

    def connection_made(self, transport):
        super().connection_made(BoundedTransport(transport, self.limits["nativeControl"], self.loop.time))

    def data_received(self, data):
        step = self.limits["nativeControl"]["readChunkBytes"]
        for start in range(0, len(data), step):
            if self.transport.is_closing() or self.overflowed:
                break
            super().data_received(data[start:start + step])

    def process_event(self, event):
        # Pinned 17.4 hook. This is the last point before a frame enters its assembler.
        if self.transport.is_closing():
            return
        try:
            if isinstance(event, Frame):
                if event.opcode in {Opcode.PING, Opcode.PONG}:
                    self.native.spend(1)
                elif event.opcode in {Opcode.BINARY, Opcode.TEXT, Opcode.CONT}:
                    if self.overflowed:
                        return
                    event = self._reserve_frame(event)
                    if event is None:
                        return
        except AudioOverflow:
            self.overflowed = True
            return
        except ContractError:
            self.transport.abort()
            return
        super().process_event(event)

    def admit(self, *, capture=False):
        self.admitted = True
        self.audio_allowed = capture

    def admit_profile(self):
        self.admit()
        self.profile = True
        maximum = self.contracts.profile_limits["frameBytes"]
        self.protocol.max_message_size = maximum
        self.transport.limit = maximum + 256

    def release(self, message):
        if isinstance(message, bytes):
            self.held_samples -= self._samples(len(message))
            self.held_bytes -= len(message)
        else:
            self.held_text -= 1
            if self.profile:
                self.profile_bytes -= len(message.encode("utf-8"))

    def check_audio(self):
        if self.overflowed:
            raise AudioOverflow("Audio receive queue is full.")

    def _samples(self, byte_count):
        # Reserve at least one sample for malformed or incomplete messages until framing validates them.
        sample_bytes = self.limits["sampleBytes"]
        payload = byte_count - self.limits["headerBytes"]
        return max(1, (payload + sample_bytes - 1) // sample_bytes)

    def _reserve_frame(self, frame):
        first = frame.opcode is not Opcode.CONT
        if first:
            self.fragment_type = frame.opcode
            self.fragment_bytes = 0
            self.fragment_count = 0
            self.binary_fragments.clear()
        self.fragment_count += 1
        if self.fragment_count > self.limits["nativeControl"]["fragmentsPerMessage"]:
            raise ContractError("WebSocket fragmentation limit exceeded.")
        received = len(frame.data)
        if self.fragment_type is Opcode.BINARY:
            if not self.audio_allowed:
                raise ContractError("Unexpected physical audio input.")
            total = self.fragment_bytes + received
            max_capture = self.limits["headerBytes"] + self.limits["captureBlockSamples"] * self.limits["sampleBytes"]
            if total > max_capture:
                raise ContractError("Capture message is too large.")
            if frame.fin:
                raw = bytes(self.binary_fragments) + bytes(frame.data)
                header, _ = decode_frame(self.contracts, raw)
                if header["direction"] != "capture":
                    raise ContractError("Unexpected physical audio direction.")
            held_samples = self.held_samples + self._samples(total)
            if not first:
                held_samples -= self._samples(self.fragment_bytes)
            rate = self.limits["ratePerDirection"]
            if held_samples > rate["sampleBurst"] or self.held_bytes + received > rate["wireByteBurst"]:
                raise AudioOverflow("Audio receive queue is full.")
            self.held_samples = held_samples
            self.held_bytes += received
            self.fragment_bytes = total
            if frame.fin:
                self.binary_fragments.clear()
                return Frame(Opcode.BINARY, raw)
            self.binary_fragments.extend(frame.data)
            return None
        elif first:
            if self.profile:
                limit = 4
            else:
                limit = self.limits["streamControl"]["messageBurst"] if self.admitted else 1
            if self.held_text >= limit:
                raise ContractError("WebSocket text backlog exceeded.")
            self.held_text += 1
        if self.profile:
            self.profile_bytes += received
            if self.profile_bytes > self.contracts.profile_limits["frameBytes"]:
                raise ContractError("Profile text backlog exceeded.")
        self.fragment_bytes += received
        return frame
