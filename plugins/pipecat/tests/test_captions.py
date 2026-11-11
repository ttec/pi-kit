import unittest
from types import SimpleNamespace

from voice_transport.captions import CaptionTimeline


class CaptionTests(unittest.IsolatedAsyncioTestCase):
    async def test_order_is_reserved_at_speech_and_pauses_reuse_the_user_block(self):
        captions = CaptionTimeline()
        updates, finals = [], []

        async def transcript(role, utterance_id, text, **kwargs):
            finals.append((role, utterance_id, text, kwargs))

        events = SimpleNamespace(caption=updates.append, transcript=transcript)
        # Late arrival can still carry a timestamp from before the reply.
        reply = captions.start("assistant", at_ms=3000)
        first = captions.start("user", at_ms=500)
        second = captions.start("user", at_ms=2000)
        next_user = captions.start("user", at_ms=3500)
        self.assertEqual(first.presentation["blockOrder"], second.presentation["blockOrder"])
        self.assertGreater(second.presentation["fragmentOrder"], first.presentation["fragmentOrder"])
        self.assertLess(first.presentation["blockOrder"], reply.presentation["blockOrder"])
        self.assertLess(reply.presentation["blockOrder"], next_user.presentation["blockOrder"])
        first.update(events, "Hel")
        first.update(events, "Hello")
        first.update(events, "Hello")
        await first.finish(events, "Hello there.", microphone=True)
        self.assertEqual([item["text"] for item in updates], ["Hel", "Hello"])
        self.assertEqual(finals, [("user", first.utterance_id, "Hello there.", {
            "microphone": True, "presentation": first.presentation, "revision": 3,
        })])

    async def test_provider_renewal_cannot_reuse_saved_block_order(self):
        captions = CaptionTimeline()
        original = captions.start("user", at_ms=1000)
        captions.renew()
        renewed = captions.start("user", at_ms=10)
        self.assertGreater(renewed.presentation["blockOrder"], original.presentation["blockOrder"])

    async def test_late_reply_preserves_chronological_order_without_changing_published_fragments(self):
        captions = CaptionTimeline()
        first = captions.start("user", at_ms=100)
        later = captions.start("user", at_ms=300)
        reply = captions.start("assistant", at_ms=200)
        continuation = captions.start("user", at_ms=400)
        self.assertEqual(first.presentation["blockOrder"], later.presentation["blockOrder"])
        self.assertEqual(continuation.presentation["blockOrder"], later.presentation["blockOrder"])
        self.assertLess(first.presentation["fragmentOrder"], reply.presentation["fragmentOrder"])
        self.assertLess(reply.presentation["fragmentOrder"], later.presentation["fragmentOrder"])
