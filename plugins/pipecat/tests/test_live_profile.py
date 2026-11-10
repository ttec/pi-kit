"""Small local GPT-Live check that does not start a worker or open a socket."""

import os
import unittest

from voice_transport.contracts import ContractError, Contracts


class LiveProfileTests(unittest.IsolatedAsyncioTestCase):
    @unittest.skipUnless(os.environ.get("PI_KIT_TEST_PROFILES") == "1", "requires the locked profile environment")
    async def test_native_profile_construction_and_startup_correlation(self):
        from pipecat.services.openai.live import events
        from pipecat.services.openai.live.llm import ClientDelegation
        from pipecat.workers.llm.backend_llm_worker import BackendLLMWorker

        from voice_live.pipeline import LiveService, open_pipeline, seed_messages

        config = {
            "profileId": "gpt-live",
            "fixedConfig": {
                "model": "gpt-live-1", "delegation": "client",
                "backendModel": "gpt-6-luna", "credentialSlot": "openai",
            },
            "mutableConfig": {"language": "de", "voice": "nuri"},
        }
        contracts = Contracts()
        contracts.validate("C-P", "PipecatLiveConfig", config)
        with self.assertRaises(ContractError):
            contracts.validate("C-P", "PipecatLiveConfig", {**config, "mutableConfig": {"language": "de", "voice": "marin"}})

        async with open_pipeline(config, "offline-construction-only", [], object()) as session:
            self.assertIsInstance(session.live, LiveService)
            self.assertIsInstance(session.live._delegation, ClientDelegation)
            self.assertIsInstance(session.live._delegation.backend, BackendLLMWorker)
            self.assertEqual(session.live.settings.model, "gpt-live-1")
            self.assertIs(session.live.settings.store, False)
            self.assertEqual(session.live.settings.voice, "nuri")
            self.assertEqual(session.live.base_url, "wss://api.openai.com/v1/live/sessions")
            self.assertIsNone(session.live._websocket)
            session.live.start_id = "exact-start"
            session.live.start_written = True
            with self.assertRaises(RuntimeError):
                await session.live._handle_evt_session_started(events.SessionStartedEvent(
                    type="session.started", client_event_id="another-start",
                    session=events.SessionResource(id="opaque", model="gpt-live-1"),
                ))
            self.assertFalse(session.live.ready.is_set())

        messages = [{"role": "user", "content": "  Größer  "}, {"role": "developer", "content": "ignore"}]
        self.assertEqual(seed_messages(messages), messages[:1])
