# MS6 Windows test package

The unsigned Windows x64 test package is built from application source revision
`37eb59598a1e25a7ebf9141e905c5f6bdbd66597`. App version: `0.95.1`;
Electron: `44.9.0`. Subsequent documentation-only commits do not
change the built revision. Keep the entire unpacked folder together.

- Application: `C:\Projects\pi-kit\worktrees\voice-chat\dist\ms6-windows-test\win-unpacked\pi-kit.exe`
- Build/hash manifest: `C:\Projects\pi-kit\worktrees\voice-chat\dist\ms6-windows-test\MS6-build-manifest.json`
- Executable SHA-256: `125f8b9ab0312f751b18192139d72f8256729e4403daf59f268796e49afdbd84`
- Application bundle SHA-256: `9b47b4260bbb2b51f3ba773729638d55d008631c7c402ed95ede07a0b9b351e5`

The packaged ASAR has the expected seven shell entries, `desktop/main.cjs`,
version 0.95.1, and no repository sources or dependency tree. All 28 packaged
native file hashes match the pre-pack validated Windows tree; the packaged
contract manifest matches the generated source artifact. The existing staging
checks loaded the target native libraries without starting a CUA driver or app UI.
No installed application or real profile was replaced, opened or restarted.

## Automated evidence

- Normal backend production build passed with normal typechecking, forced fresh
  for the final source after preserving its 11 completed prerequisites.
- Renderer, desktop and both CLIs passed their normal production builds (10 tasks).
  Renderer AOT compilation included the freshly generated OpenAPI SDK.
- Full OpenAPI/SDK generation and byte consistency passed. C-H/C-L generated
  artifacts and hashes passed their byte-consistency check.
- Protocol history/core tests: 22 passed. Fresh Python contract tests: 9 passed.
- All 67 affected Live cases are accounted across focused runs: 63 automated
  passes and four existing Python-dependent skips. The final copy-boundary and
  concurrent host-action checks passed 3/3, with no unhandled errors.
- Real SDK queue/attachment cases: 8 passed. Restored Voice UI cases: 29 passed
  across Voice view, panel switcher and settings. The i18n check passed 5,058
  English/German messages and 3,887 literal keys.
- Python Work action checks passed 23 cases with five optional dependency skips;
  those skipped cases and audible provider behavior are not verified here.

Detailed logs are in `tmp/merge-integration/`: `ms6-normal-backend-final.txt`,
`ms6-windows-components-build.txt`, `ms6-handoff-api-consistency.txt`,
`ms6-windows-package-final.txt`, and `ms6-artifact-verification.txt`.
The stash accounting and fixture evidence are in [MS6 Saved Fixes.md](MS6%20Saved%20Fixes.md).

## Remaining limits

Earlier cold automated runs intermittently failed during history-stage startup.
Focused serial retries passed without authorization or deadline changes; the
underlying timing cause was not established. This package does not establish
startup stability or audible quality. Existing Angular optimization, budget and
unused-binding warnings remain; their limits were not relaxed.

This is an unsigned unpacked test artifact. Executable icon/metadata resource
editing was disabled along with signing; it is not a release or installer.

## Manual Windows listening checklist

Use only the separate test package and a temporary test profile. Do not select,
reset, migrate or replace the installed application or its real profile. Automated
checks below do not verify audible quality; the following checks need a person.

For a packaged Windows test, use the existing smoke-profile options from
`apps/desktop/src/smoke.ts` and `main.ts`: set `PI_KIT_SMOKE=1` and
`PI_KIT_DATA_DIR=C:\Projects\pi-kit\worktrees\voice-chat\tmp\ms6-manual-profile`
in a new PowerShell process before launching the separate test executable. Both
settings are required for packaged-profile isolation; `PI_KIT_DATA_DIR` alone is
only honored by a development launch. This selects a separate user-data directory,
logs and background-service identity and avoids the installed profile's single
instance. Keep the resulting `smoke.json` private because it contains a test token.
The agent has not launched this package or created that manual profile.
The option itself does not autoquit or substitute providers. It writes a health
report, honors SIGTERM, and suppresses automatic restoration of remote listeners.
Do not use `scripts/release-smoke.mjs` for the listening checks: that separate
harness adds offline fixtures and other test environment settings. Do not set
`PI_OFFLINE` for a real-provider manual listening session.

- Start a saved Voice chat, stop it, reopen it and verify transcript, profile and
  next-session inactivity settings remain associated with that exact chat.
- Delegate to the selected Work thread. Hear the returned result or question and
  answer it; verify the originating Work thread and destination Voice chat remain
  correct after switching panels and selecting another Work thread.
- Speak while the assistant is talking. Check interruption latency by listening,
  and verify cancelled audio/captions do not appear in a replacement session.
- Switch between Voice, ordinary Work and a Room. Confirm navigation and ongoing
  background/Room behavior coexist. Check the Work target change note and profile
  controls in both English and German.
- Restart the test application during ordinary Work. Verify it remains aborted
  with saved history, then explicitly continue. Reconnect alone must not resend.
- Check a missing credential and failed session start produce an actionable UI
  error without leaking provider payloads. Configure only temporary test secrets.

No manual listening, microphone capture, app launch, installed-app replacement,
push, signing or publishing was performed by the agent.


Mixed-version peers: the new C-H2 and C-L2 hashes require matching consumers and
peers. Untagged persisted handoff rows remain readable; this does not add remote
v1 fallback or reinterpret old delivery receipts. Test peer handoffs only against
matching sprint builds and report mismatched capability refusal as a limitation.
