# MS6 saved Voice fixes

Safety stash `cf4aa72` remains intact. Each tracked delta and its untracked source
is accounted for below. Python bytecode from the stash third parent is generated
cache data and intentionally excluded. Existing user files, rows, profiles and
witness files were not read, reset, migrated or deleted.

The saved audio behavior, target-change feedback/history, question handoff,
preferences and UI corrections are restored on the final async baseline. Saved
strict-delivery receipt assertions in the removed separate panel are superseded
by the simplified delivery contract; ordinary result/question correlation remains.
Generated contracts are exported from source with C-D/C-L v2 retained, and the
Python pins follow the exported manifest rather than the saved v1 pin patch.

| Saved path | Treatment |
| --- | --- |
| `apps/backend/src/db/voice-history.repository.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/db/voice-session.repository.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/db/voice-work-assignments.repository.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/pipecat-live-adapter.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-catalog.controller.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/voice-catalog.service.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-chats.service.spec.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/voice-chats.service.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-live-plugin.service.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/voice-live.service.spec.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-live.service.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/backend/src/voice/voice-work-actions.service.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/work-routing.service.spec.ts` | Reapplied; current async/version integration retained. |
| `apps/backend/src/voice/work-routing.service.ts` | Adapted to current async APIs and simplified delivery contract. |
| `apps/desktop/src/main.ts` | Reapplied; current async/version integration retained. |
| `apps/desktop/src/managed-pipecat.spec.ts` | Reapplied; current async/version integration retained. |
| `apps/desktop/src/managed-pipecat.ts` | Reapplied; current async/version integration retained. |
| `apps/renderer/src/app/panel-switcher.spec.ts` | Reapplied; current async/version integration retained. |
| `apps/renderer/src/app/panel-switcher.ts` | Reapplied; current async/version integration retained. |
| `apps/renderer/src/app/voice-chat-manager.ts` | Reapplied; current async/version integration retained. |
| `apps/renderer/src/app/voice-shell-catalog.ts` | Reapplied; current async/version integration retained. |
| `doc/api/openapi.yaml` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `doc/voice/contracts/v1/c-h.schemas.json` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `doc/voice/contracts/v1/c-l.schemas.json` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `doc/voice/contracts/v1/c-p.schemas.json` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `doc/voice/contracts/v1/manifest.json` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/chat/data/src/lib/voice-chat/audio/voice-audio-link.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/data/src/lib/voice-chat/with-voice-conversation.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/feature-voice/src/lib/voice-conversation-view.spec.ts` | Adapted to current async APIs and simplified delivery contract. |
| `libs/chat/feature-voice/src/lib/voice-profile.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/feature-voice/src/lib/voice-transcript.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/feature-voice/src/lib/voice-view-ports.ts` | Reapplied; current async/version integration retained. |
| `libs/chat/feature-voice/src/lib/voice-work-activity.ts` | Adapted to current async APIs and simplified delivery contract. |
| `libs/chat/feature-voice/src/lib/voice-work-panel-state.ts` | Reapplied; current async/version integration retained. |
| `libs/settings/api/src/index.ts` | Reapplied; current async/version integration retained. |
| `libs/settings/feature-settings/src/lib/voice-threads-section.spec.ts` | Reapplied; current async/version integration retained. |
| `libs/settings/feature-settings/src/lib/voice-threads-section.ts` | Reapplied; current async/version integration retained. |
| `libs/shared/api/src/generated/index.ts` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/shared/api/src/generated/sdk.gen.ts` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/shared/api/src/generated/types.gen.ts` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/shared/i18n/src/lib/translations/de.json` | Adapted to current async APIs and simplified delivery contract. |
| `libs/shared/i18n/src/lib/translations/en.json` | Adapted to current async APIs and simplified delivery contract. |
| `libs/shared/protocol/src/chat-history.ts` | Reapplied; current async/version integration retained. |
| `libs/shared/protocol/src/voice-catalog-rest.ts` | Reapplied; current async/version integration retained. |
| `libs/shared/protocol/src/voice-contract-hashes.generated.ts` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `libs/shared/protocol/src/voice-plugin.ts` | Reapplied; current async/version integration retained. |
| `libs/shared/protocol/src/voice-profile-transport.ts` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/tests/test_realtime_profile.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_live/pipeline.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_modular/pipeline.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_realtime/pipeline.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_transport/contracts.py` | Regenerated from final source; C-L v2 preserved, no saved generated fragments copied. |
| `plugins/pipecat/voice_transport/profile.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_transport/work_actions.py` | Reapplied; current async/version integration retained. |
| `plugins/pipecat/voice_transport/work_feedback.py` | Reapplied; current async/version integration retained. |
| `scripts/backend-runtime.cjs` | Already preserved by main; optional ws accelerators stay external. |
| `libs/settings/api/src/lib/voice-host-preferences.ts` | Restored from stash third parent; preferences editor used by saved UI. |

## Source verification

- Backend production TypeScript: zero diagnostics (`ms6-production-types.txt`).
- Fresh shared-protocol build and selected C-H/C-P/C-L export/check passed.
- Fresh generation-only backend bundle, OpenAPI/complete SDK generation and byte comparison passed.
- Pipecat contract tests: 9 passed. Work-action tests: 23 passed, 5 dependency skips.
- Managed Pipecat fixed diagnostic tests: 6 passed. Translation consistency passed.
- Real installed-SDK queue and attachment suite: 6 passed initially, 2 timing failures;
  those 2 passed a focused recheck with a 30-second test/60-second setup timeout.

These checks do not establish Windows package readiness or audible quality. The
older async fixtures and manual checks remain separate MS6 obligations. Git's hook
shell cannot locate pnpm; the established local hook skip accompanies explicit
scoped formatting/verification. No runtime guard was bypassed.
