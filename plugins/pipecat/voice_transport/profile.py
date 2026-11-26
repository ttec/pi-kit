"""One admitted Pipecat session and its independently reconnectable PCM lane."""

import asyncio
import json
import os
import uuid
from collections import deque

from websockets.exceptions import ConnectionClosed

from .bounded_socket import AudioOverflow, Credit
from .contracts import ContractError
from .work_discovery import WorkTargets
from .framing import advance_cursor, advance_epoch, decode_frame, encode_frame, new_cursor


class ProfileSession:
    def __init__(self, sidecar, socket, session, current):
        self.sidecar = sidecar
        self.contracts = sidecar.contracts
        self.socket = socket
        self.session = session
        self.current = current
        self.limit = self.contracts.profile_limits
        self.seq = 0
        self.profile_id = None
        self.pipeline = None
        self.audio_lane = None
        self.segment_active = False
        self.segment_lane = None
        self.ready = False
        self.failure_sent = False
        self.ending = False
        self.revoked = False
        self.snapshot = None
        self.checkpoint = None
        self.runner = None
        self.started = asyncio.Event()
        self.stopped = asyncio.Event()
        self.commands = set()
        self.calls = {}
        self.expired_work_replies = deque(maxlen=self.limit["pendingCalls"] * 2)
        self.writer = asyncio.Lock()
        self.senders = 0
        self.captions = {}
        self.caption_task = None
        self.debug_enabled = False
        self.debug_steps = deque(maxlen=24)
        self.work_targets = WorkTargets()
        self.work_event_cache = {}
        self.work_event_processing = set()
        self.work_event_attempts = {}
        self.work_event_presented = set()
        self.work_event_queue = deque(maxlen=32)
        self.work_event_task = None

    def revoke(self):
        self.revoked = True
        self.ready = False
        self.captions.clear()
        self.debug_steps.clear()
        if self.caption_task is not None:
            self.caption_task.cancel()
        self.stopped.set()
        if self.pipeline is not None:
            self.pipeline.retire()
        if self.audio_lane is not None:
            self.audio_lane.close()

    async def run(self):
        try:
            async with asyncio.TaskGroup() as group:
                try:
                    await self._read(group)
                finally:
                    self.revoke()
                    for task in list(self.commands):
                        task.cancel()
        except* (ConnectionClosed, ContractError, TimeoutError):
            pass

    async def _read(self, group):
        budget = Credit(40, 20, self.sidecar.loop.time)
        async for message in self.socket:
            try:
                self.current()
                budget.spend(1)
                if not isinstance(message, str):
                    raise ContractError("Profile requires text messages.")
                parsed = self.contracts.validate(
                    "C-L", "VoiceProfileHostMessage", json.loads(message),
                )
                kind = parsed["kind"]
                if kind == "historySnapshot" and self.profile_id is None and self.snapshot is None:
                    self.snapshot = parsed["page"]
                elif kind == "checkpointSnapshot" and self.profile_id is None and self.checkpoint is None:
                    self.checkpoint = parsed["checkpoint"]
                elif kind == "start" and self.profile_id is None and self.snapshot is not None:
                    self.profile_id = parsed["effectiveConfig"]["profileId"]
                    self._task(group, self._start(parsed))
                elif kind in {"historyReply", "workReadReply", "workActionReply", "workEventsReply"}:
                    reply = parsed if kind in {"workActionReply", "workEventsReply"} else parsed["reply"]
                    pending = self.calls.get(reply["callId"])
                    expired = (kind, reply["callId"])
                    if pending is None and expired in self.expired_work_replies:
                        self.expired_work_replies.remove(expired)
                        continue
                    if pending is None or pending[0] != kind or pending[1].done():
                        raise ContractError("Unexpected profile reply.")
                    pending[1].set_result(reply)
                elif kind in {"input", "flush"} and self.ready and not self.ending:
                    if len(self.commands) > self.limit["pendingCalls"]:
                        raise ContractError("Profile command limit exceeded.")
                    if kind == "flush":
                        self.ending = True
                        self.ready = False
                    self._task(group, self._input(parsed) if kind == "input" else self._flush(parsed))
                elif kind == "workEvent" and self.ready and not self.ending:
                    if len(self.work_event_queue) == self.work_event_queue.maxlen:
                        raise ContractError("Work event backpressure exceeded.")
                    self.work_event_queue.append((parsed["event"], parsed["context"]))
                    if self.work_event_task is None or self.work_event_task.done():
                        self.work_event_task = self._task(group, self._drain_work_events())
                elif kind == "workTargetChanged" and self.ready and not self.ending:
                    await self.pipeline.work_target_changed(parsed["target"])
                else:
                    raise ContractError("Unexpected profile command.")
            except (ValueError, RecursionError):
                raise ContractError("Invalid profile message.") from None
            finally:
                self.socket.release(message)

    def _task(self, group, coroutine):
        task = group.create_task(coroutine)
        self.commands.add(task)
        task.add_done_callback(self.commands.discard)
        return task

    def _remember_work_event(self, event):
        self.work_event_cache[event["eventId"]] = event
        while len(self.work_event_cache) > 32:
            oldest = next(iter(self.work_event_cache))
            self.work_event_cache.pop(oldest)
            self.work_event_attempts.pop(oldest, None)
            self.work_event_presented.discard(oldest)

    async def _drain_work_events(self):
        while self.ready and not self.ending and self.work_event_queue:
            await self._work_event(*self.work_event_queue.popleft())

    async def work_events(self, request):
        call_id = str(uuid.uuid4())
        reply = await self._request(call_id, {"kind": "workEvents", "callId": call_id, "request": request}, "workEventsReply")
        for event in reply["result"].get("events", []):
            self._remember_work_event(event)
        return reply["result"]

    async def _work_event(self, event, context):
        event_id = event["eventId"]
        if event_id in self.work_event_processing or event_id in self.work_event_presented or self.work_event_attempts.get(event_id, 0) >= 2:
            return
        self.work_event_processing.add(event_id)
        self.work_event_attempts[event_id] = self.work_event_attempts.get(event_id, 0) + 1
        self._remember_work_event(event)
        try:
            if not (await self.work_events({"op": "accept", "eventId": event_id})).get("accepted"):
                return
            decision = event.get("decision") or await self.pipeline.interpret_work_event(event["feedback"], context)
            self.current()
            if decision is None:
                return
            if not (await self.work_events({"op": "decide", "eventId": event_id, **decision})).get("accepted"):
                return
            try:
                if not await self.pipeline.present_work_event(event, decision):
                    return
            except Exception:
                # Presentation is optional output. Keep its durable decision for replay without ending the call.
                return
            if not (await self.work_events({"op": "presented", "eventId": event_id})).get("accepted"):
                return
            self.work_event_presented.add(event_id)
            self.work_event_cache[event_id] = {**event, "accepted": True, "presented": True, "decision": decision}
        except (TimeoutError, ValueError):
            # Undecided or unpresented events remain replayable on reconnect.
            return
        finally:
            self.work_event_processing.discard(event_id)

    async def _start(self, message):
        from pipecat.workers.runner import WorkerRunner
        if message["session"] != self.session:
            raise ContractError("Profile does not match this capability.")
        self.debug_enabled = message.get("voiceDebug") is True
        if self.profile_id == "modular":
            from voice_modular.pipeline import open_pipeline

            schema = "PipecatModularConfig"
        elif self.profile_id == "gpt-live":
            from voice_live.pipeline import open_pipeline

            schema = "PipecatLiveConfig"
        elif self.profile_id == "openai-realtime":
            from voice_realtime.pipeline import open_pipeline

            schema = "PipecatRealtimeConfig"
        else:
            raise ContractError("Profile is unavailable.")
        config = self.contracts.validate("C-P", schema, message["effectiveConfig"])
        bootstrap = {k: message[k] for k in ("session", "effectiveConfig", "configRevision", "historyHeadSeq")}
        bootstrap["historySnapshot"] = self.snapshot
        if self.checkpoint is not None:
            bootstrap["state"] = self.checkpoint
        self.contracts.validate("C-L", "VoiceSessionBootstrap", bootstrap)
        if self.checkpoint is not None:
            expected = {"profileId": self.profile_id, "historyHeadSeq": self.checkpoint["throughHistorySeq"]}
            if self.checkpoint["formatVersion"] != 1 or self.checkpoint["state"] != expected:
                raise ContractError("Unsupported profile checkpoint.")
        messages = [
            {"role": item["role"], "content": item["text"]}
            for item in self.snapshot["items"]
            if item["type"] == "message" and item["role"] in {"user", "assistant"} and item["text"]
        ]
        self.snapshot = self.checkpoint = None
        options = (
            {"local_turn_detection": True}
            if self.profile_id == "openai-realtime" and os.environ.get("PI_KIT_REALTIME_LOCAL_VAD") == "1"
            else {}
        )
        try:
            async with open_pipeline(config, message.pop("credential"), messages, self, **options) as pipeline:
                self.pipeline = pipeline
                self.current()
                self.runner = WorkerRunner(handle_sigint=False, handle_sigterm=False)

                @pipeline.worker.event_handler("on_pipeline_started")
                async def started(_worker, _frame):
                    self.started.set()

                await self.runner.add_workers(pipeline.worker)
                self.runner_task = asyncio.create_task(self.runner.run())
                self.runner_task.add_done_callback(lambda _task: self.stopped.set())
                try:
                    async with asyncio.timeout(15):
                        await self.started.wait()
                        initialize = getattr(pipeline, "start", None)
                        if initialize is not None:
                            await initialize()
                    self.current()
                    if self.runner_task.done() or not self.pipeline.active:
                        raise ContractError("Profile worker failed to start.")
                    self.ready = True
                    await self._event("pluginReady", {"throughHistorySeq": message["historyHeadSeq"]})
                    await self.stopped.wait()
                    if not self.revoked and not self.ending:
                        await self.failed()
                finally:
                    self.ready = False
                    self.pipeline.retire()
                    await self.runner.cancel()
                    await self.runner_task
        except ConnectionClosed:
            raise
        except Exception:
            await self.failed()
            raise ContractError("Profile worker unavailable.") from None

    async def _input(self, command):
        receipt = command["input"]
        try:
            async with asyncio.timeout(7):
                applied = await self.pipeline.input(receipt)
        except (RuntimeError, TimeoutError):
            applied = False
        if applied is False:
            await self._send({"kind": "notApplied", "callId": command["callId"]})
            if not self.pipeline.active:
                await self.failed()
            return
        await self._event("inputApplied", {k: receipt[k] for k in ("inputId", "messageId")}, command["callId"])

    async def _flush(self, command):
        if self.audio_lane is not None:
            self.audio_lane.close()
        async with asyncio.timeout(7):
            prepare_end = getattr(self.pipeline, "prepare_end", None)
            if prepare_end is not None:
                await prepare_end()
            await self.runner.stop_when_done()
            await self.runner_task
        position = command["throughHistorySeq"]
        checkpoint = {
            "formatVersion": 1,
            "writeId": command["writeId"],
            "expectedRevision": command["expectedRevision"],
            "throughHistorySeq": position,
            "state": {"profileId": self.profile_id, "historyHeadSeq": position},
        }
        await self._send({
            "kind": "flushed", "callId": command["callId"], "checkpoint": checkpoint,
            "finish": {
                "endId": command["endId"], "finalStateRevision": command["expectedRevision"] + 1,
                "throughHistorySeq": position, "lastEventSeq": self.seq,
            },
        })

    async def history(self, call):
        return await self._request_history(call["callId"], {"kind": "readHistory", "call": call})

    async def latest_work_history(self, count):
        call_id = str(uuid.uuid4())
        reply = await self._request_history(call_id, {
            "kind": "readCurrentWorkHistory", "callId": call_id, "count": count,
        })
        if reply["ok"] and reply["result"]["chatRef"]["type"] != "work":
            raise ContractError("Unexpected selected work history source.")
        return reply

    async def read_work(self, operation, params):
        call_id = str(uuid.uuid4())
        return await self._request(call_id, {
            "kind": "workRead",
            "call": {"v": 1, "callId": call_id, "op": operation, "params": params},
        }, "workReadReply")

    async def work_action(self, turn, action):
        for attempt in range(2):
            call_id = str(uuid.uuid4())
            try:
                reply = await self._request(call_id, {
                    "kind": "workAction", "callId": call_id, "turn": turn, "action": action,
                }, "workActionReply")
                result = reply["result"]
                return {"status": "unknown"} if attempt and result["status"] == "unavailable" else result
            except TimeoutError:
                if attempt or not self.ready or self.ending:
                    raise

    async def interrupt_work_action(self, turn):
        if self.ready and not self.ending:
            await self._send({"kind": "workActionInterrupted", "turn": turn})

    async def _request_history(self, call_id, message):
        return await self._request(call_id, message, "historyReply")

    async def _request(self, call_id, message, reply_kind):
        if not self.ready or len(self.calls) >= self.limit["pendingCalls"]:
            raise ContractError("Profile call unavailable.")
        if call_id in self.calls:
            raise ContractError("Repeated live profile request.")
        future = asyncio.get_running_loop().create_future()
        self.calls[call_id] = (reply_kind, future)
        try:
            await self._send(message)
            async with asyncio.timeout(5):
                return await asyncio.shield(future)
        except (TimeoutError, asyncio.CancelledError):
            if reply_kind in {"workReadReply", "workActionReply"} and not future.done():
                self.expired_work_replies.append((reply_kind, call_id))
            raise
        finally:
            self.calls.pop(call_id, None)
            future.cancel()

    async def latest_history(self, count):
        return await self.history({
            "v": 1, "callId": str(uuid.uuid4()), "op": "getChatHistory",
            "params": {
                "chatRef": {"type": "voice", **self.session["voiceChatRef"]},
                "selection": {"kind": "latest", "count": count},
            },
        })

    async def _event(self, kind, payload, call_id=None, microphone=False):
        self.seq += 1
        event = {
            "v": 1, "eventId": str(uuid.uuid4()), "session": self.session, "seq": self.seq,
            "type": kind, "payload": payload,
        }
        envelope = {"kind": "microphoneFinal" if microphone else "event", "event": event}
        if call_id is not None:
            envelope.update(kind="applied", callId=call_id)
        await self._send(envelope)

    async def _send(self, message):
        if self.senders >= self.limit["pendingCalls"]:
            raise ContractError("Profile write queue exceeded.")
        checked = self.contracts.validate("C-L", "VoiceProfileSidecarMessage", {"v": 2, **message})
        self.senders += 1
        try:
            async with self.writer:
                await self.sidecar._send(self.socket, checked, self.current)
        finally:
            self.senders -= 1

    def caption(self, update):
        if not self.ready or self.ending or self.revoked:
            return
        self.captions[update["utteranceId"]] = update
        if len(self.captions) > 8:
            self.captions.pop(next(iter(self.captions)))
        if self.caption_task is None:
            self.caption_task = asyncio.create_task(self._flush_observations())

    def debug_step(self, turn, step):
        if not self.debug_enabled or not self.ready or self.ending or self.revoked:
            return
        self.debug_steps.append({"kind": "debugStep", "session": self.session, "turn": turn, "step": step})
        if self.caption_task is None:
            self.caption_task = asyncio.create_task(self._flush_observations())

    async def _flush_observations(self):
        debug_next = False
        try:
            while (self.captions or self.debug_steps) and self.ready and not self.ending:
                # A display update may wait behind a control write, never the inverse.
                await asyncio.sleep(0.08)
                if not self.ready or self.ending:
                    break
                if self.senders or self.writer.locked():
                    continue
                if self.debug_steps and (debug_next or not self.captions):
                    try:
                        await self._send(self.debug_steps.popleft())
                    except ContractError:
                        pass
                    debug_next = False
                elif self.captions:
                    update = self.captions.pop(next(iter(self.captions)))
                    await self._send({"kind": "caption", "session": self.session, "update": update})
                    debug_next = True
        except (ConnectionClosed, ContractError, TimeoutError):
            self.captions.clear()
            self.debug_steps.clear()
        finally:
            self.caption_task = None

    async def transcript(self, role, utterance_id, text, *, microphone=False, presentation=None, revision=1):
        if self.ready and text:
            self.captions.pop(utterance_id, None)
            payload = {
                "utteranceId": utterance_id, "revision": revision, "role": role,
                "text": text, "phase": "final",
            }
            if presentation is not None:
                payload["presentation"] = presentation
            await self._event("transcriptUpdated", payload, microphone=microphone)

    async def failed(self):
        if self.revoked or self.ending or self.failure_sent:
            return
        self.failure_sent = True
        self.ready = False
        try:
            await self._event("pluginFailed", {
                "error": {
                    "code": "PLUGIN_UNAVAILABLE", "message": "The voice profile stopped.", "recovery": "refreshSession",
                },
            })
        finally:
            self.socket.transport.abort()

    async def interrupt(self):
        self.segment_active = False
        self.segment_lane = None
        lane = self.audio_lane
        if lane is None:
            return
        if lane.desktop_interrupt is not None:
            lane.desktop_interrupt.set()
        elif not lane.muted:
            lane.muted = True
            await self._send({"kind": "interrupt"})

    async def audio(self, pcm):
        if not self.ready:
            return
        if getattr(self.pipeline, "continuous", False):
            lane = self.audio_lane
        else:
            if not self.segment_active:
                self.segment_active = True
                self.segment_lane = self.audio_lane
            lane = self.segment_lane
        if lane is not None and lane is self.audio_lane:
            try:
                return await lane.play(pcm)
            except AudioOverflow:
                # The lane reader reports capture overflow before retiring.
                return
            except (ConnectionClosed, ContractError, TimeoutError):
                lane.close()

    async def segment_end(self):
        lane = self.segment_lane
        self.segment_active = False
        self.segment_lane = None
        if self.ready and lane is not None and lane is self.audio_lane:
            try:
                return await lane.finish_segment()
            except AudioOverflow:
                return
            except (ConnectionClosed, ContractError, TimeoutError):
                lane.close()

    async def run_audio(self, socket, audio, current):
        if not self.ready or self.audio_lane is not None:
            raise ContractError("Profile audio is unavailable.")
        lane = ProfileAudio(self, socket, audio, current)
        self.audio_lane = lane
        try:
            await lane.run()
        finally:
            if self.audio_lane is lane:
                self.audio_lane = None


class ProfileAudio:
    def __init__(self, profile, socket, connection, current):
        self.profile = profile
        self.sidecar = profile.sidecar
        self.contracts = profile.contracts
        self.socket = socket
        self.current = current
        self.capture = new_cursor("capture") if "captureEpoch" in connection else None
        self.playback = new_cursor("playback") if "playbackEpoch" in connection else None
        self.remainder = None
        self.muted = False
        self.desktop_interrupt = None
        self.writer = asyncio.Lock()
        self.next_send = 0
        self.segment_open = False
        self.closed = False
        clock = self.sidecar.loop.time
        rate = self.sidecar.limits["ratePerDirection"]
        self.samples = Credit(rate["sampleBurst"], rate["samplesPerSecond"], clock)
        self.wire = Credit(rate["wireByteBurst"], rate["wireBytesPerSecond"], clock)
        self.controls = self.sidecar._control_credit()

    def close(self):
        self.closed = True
        self.socket.transport.abort()

    def check(self):
        self.check_authority()
        self.socket.check_audio()

    def check_authority(self):
        self.current()
        self.profile.current()

    async def run(self):
        try:
            async for message in self.socket:
                try:
                    self.check()
                    if isinstance(message, bytes):
                        await self._capture(message)
                    elif await self._control(message):
                        return
                finally:
                    self.socket.release(message)
        except AudioOverflow:
            if self.capture is None:
                return
            async with self.writer:
                await self.sidecar._send(self.socket, {
                    "kind": "audioDiscontinuity", "direction": "capture", "code": "AUDIO_DISCONTINUITY",
                    "streamEpoch": self.capture["streamEpoch"],
                }, self.check_authority)
            async with asyncio.timeout(1):
                await self.socket.wait_closed()
        finally:
            self.closed = True

    async def _capture(self, message):
        header, pcm = decode_frame(self.contracts, message)
        if self.capture is None or header["direction"] != "capture":
            raise ContractError("Unexpected profile capture.")
        self.samples.spend(header["sampleCount"])
        self.wire.spend(len(message))
        self.capture = advance_cursor(self.contracts, self.capture, header, self.remainder)
        self.remainder = None
        if self.capture is None:
            raise ContractError("Profile capture position exhausted.")
        try:
            async with asyncio.timeout(1):
                await self.profile.pipeline.capture(pcm)
        except TimeoutError:
            self.socket.check_audio()
            raise

    async def _control(self, message):
        self.controls.spend(1)
        command = self.sidecar.validate("VoiceAudioStreamControl", self.sidecar._text(message))
        kind = command["kind"]
        if kind == "captureFinal":
            if self.capture is None or self.capture.get("closed") or self.remainder is not None or any(
                self.capture[key] != command[key] for key in ("sequence", "sampleOffset", "streamEpoch")
            ):
                raise ContractError("Unexpected profile capture remainder.")
            self.remainder = command
        elif kind == "audioDiscontinuity":
            cursor = self.capture if command["direction"] == "capture" else self.playback
            if cursor is None or command["streamEpoch"] != cursor["streamEpoch"]:
                raise ContractError("Stale profile discontinuity.")
            return True
        elif kind == "advanceEpoch" and command["direction"] == "capture" and self.capture is not None:
            if self.remainder is not None:
                raise ContractError("Unfinished profile capture remainder.")
            capture = advance_epoch(self.contracts, self.capture, command)
            ready = self.sidecar.validate("VoiceSidecarCaptureEpochReady", {
                "kind": "captureEpochReady", "streamEpoch": capture["streamEpoch"],
            })
            async with self.writer:
                self.check()
                # Publish the new cursor only after its ready message drains.
                await self.sidecar._send(self.socket, ready, self.check_authority)
                self.capture = capture
        elif kind == "advanceEpoch" and command["direction"] == "playback" and self.playback is not None:
            if not self.muted:
                self.muted = True
                self.desktop_interrupt = asyncio.Event()
                try:
                    async with asyncio.timeout(0.8):
                        await self.profile.pipeline.interrupt()
                        await self.desktop_interrupt.wait()
                finally:
                    self.desktop_interrupt = None
            async with self.writer:
                self.playback = advance_epoch(self.contracts, self.playback, command)
                ready = self.sidecar.validate("VoiceSidecarPlaybackEpochReady", {
                    "kind": "playbackEpochReady", "streamEpoch": self.playback["streamEpoch"],
                })
                await self.sidecar._send(self.socket, ready, self.check)
                self.segment_open = False
                self.next_send = 0
                self.muted = False
        else:
            raise ContractError("Unexpected profile audio control.")
        return False

    async def play(self, pcm):
        if len(pcm) % 2:
            raise ContractError("Invalid profile PCM.")
        if self.playback is None or self.muted or self.closed:
            return
        epoch = self.playback["streamEpoch"]
        maximum = self.sidecar.limits["maxFrameBytes"] - self.sidecar.limits["headerBytes"]
        rate = self.sidecar.limits["ratePerDirection"]["payloadBytesPerSecond"]
        for start in range(0, len(pcm), maximum):
            await asyncio.sleep(max(0, self.next_send - self.sidecar.loop.time()))
            async with self.writer:
                if self.closed or self.muted or self.playback is None or epoch != self.playback["streamEpoch"]:
                    return
                self.check()
                block = pcm[start:start + maximum]
                header = {**self.playback, "framingVersion": 1, "sampleCount": len(block) // 2}
                self.playback = advance_cursor(self.contracts, self.playback, header)
                await self.sidecar._send(self.socket, encode_frame(self.contracts, header, block), self.check_authority)
                duration = len(block) / rate
                now = self.sidecar.loop.time()
                # Keep the sample clock moving across ordinary timer and write delays.
                # After a long stall, allow at most one packet to catch up.
                self.next_send = max(self.next_send + duration, now) if self.segment_open else now + duration
                self.segment_open = True
                if self.playback is None:
                    self.close()
                    return
        return True

    async def finish_segment(self):
        async with self.writer:
            if self.closed or self.muted or self.playback is None or not self.segment_open:
                return
            cursor = {k: self.playback[k] for k in ("streamEpoch", "sequence", "sampleOffset")}
            end = self.sidecar.validate("VoiceAudioStreamControl", {"kind": "playbackEnd", "version": 1, **cursor})
            self.check()
            await self.sidecar._send(self.socket, end, self.check_authority)
            self.segment_open = False
            return True
