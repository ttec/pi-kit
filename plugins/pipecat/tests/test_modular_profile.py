import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock


class ModularProfileTests(unittest.IsolatedAsyncioTestCase):
    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_context_only_input_is_applied_without_running_the_model(self):
        from pipecat.frames.frames import LLMMessagesAppendFrame
        from pipecat.processors.aggregators.llm_context import LLMContext
        from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
        from voice_modular.pipeline import ModularPipeline

        context = LLMContext()
        user, _assistant = LLMContextAggregatorPair(context)
        user.push_context_frame = AsyncMock()

        async def queue_frame(frame):
            await user._handle_llm_messages_append(frame)
            session.observe_user_frame(frame, context.messages)

        session = ModularPipeline(SimpleNamespace(queue_frame=queue_frame), None, None, LLMMessagesAppendFrame, None)
        quiet = {"inputId": "quiet", "messageId": "first", "historySeq": 1, "text": "  Do the work.  ", "contextOnly": True}
        await session.input(quiet)
        await session.input(quiet)
        self.assertEqual(context.messages, [{"role": "user", "content": quiet["text"]}])
        user.push_context_frame.assert_not_awaited()
        with self.assertRaisesRegex(RuntimeError, "identity conflict"):
            await session.input({key: value for key, value in quiet.items() if key != "contextOnly"})

        await session.input({"inputId": "chat", "messageId": "second", "historySeq": 2, "text": "How are you?"})
        user.push_context_frame.assert_awaited_once()
        self.assertEqual(context.messages[-1], {"role": "user", "content": "How are you?"})
