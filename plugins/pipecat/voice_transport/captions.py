"""Display-only fragments. The profile still owns canonical transcript acceptance."""

from uuid import uuid4


class CaptionFragment:
    def __init__(self, role, block_order, speech_order, utterance_id, work_boundary):
        self.role = role
        self.utterance_id = utterance_id
        self.work_boundary = work_boundary
        self.presentation = {"blockOrder": block_order, "fragmentOrder": speech_order}
        self.revision = 0
        self.text = ""

    def update(self, events, text):
        text = text.encode("utf-8")[:8192].decode("utf-8", errors="ignore")
        if not text.strip() or text == self.text:
            return
        self.text = text
        self.revision += 1
        events.caption({
            "utteranceId": self.utterance_id, "role": self.role, "presentation": self.presentation,
            "text": text, "revision": self.revision, "phase": "partial",
        })

    async def finish(self, events, text, *, microphone=False):
        await events.transcript(
            self.role, self.utterance_id, text, microphone=microphone,
            presentation=self.presentation, revision=self.revision + 1,
        )


class CaptionTimeline:
    """Speech gaps can end a fragment without starting another display block."""

    def __init__(self):
        self.fragments = []
        self.offset = 0
        self.latest = -1
        self.work_boundary = 0

    def renew(self):
        self.close_work_speech()
        self.offset = self.latest + 1
        self.fragments.clear()

    def close_work_speech(self):
        self.work_boundary += 1

    def start(self, role, utterance_id=None, at_ms=None):
        if role == "assistant":
            self.close_work_speech()
        # Native Live supplies one shared speech clock. Modular assigns the
        # order at its local VAD or at the first spoken response text frame.
        timed = isinstance(at_ms, int) and 0 <= at_ms < 10**12
        order = self.offset + at_ms * 1024 + (512 if role == "assistant" else 0) if timed else self.latest + 1
        while any(fragment[0] == order for fragment in self.fragments):
            order += 1
        self.latest = max(self.latest, order)
        index = len(self.fragments)
        while index and self.fragments[index - 1][0] > order:
            index -= 1
        preceding = self.fragments[index - 1] if index else None
        following = self.fragments[index] if index < len(self.fragments) else None
        neighbor = next((fragment for fragment in (preceding, following) if fragment and fragment[1] == role), None)
        block_order = neighbor[2] if neighbor else order
        self.fragments.insert(index, (order, role, block_order))
        if len(self.fragments) > 128:
            self.fragments.pop(0)
        return CaptionFragment(role, block_order, order, utterance_id or str(uuid4()), self.work_boundary)
