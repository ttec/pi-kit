# Pipecat voice sidecar

## Conversation profiles on Windows

Use CPython 3.12 on Windows x64. The desktop starts and pairs Pipecat automatically once its Python environment is provisioned. Create a dedicated virtual environment and install the pinned profile lock. Its header identifies the exact docopt wheel to place in a local wheel directory. The other dependencies are published on PyPI.

```powershell
$voiceVenv = Join-Path $env:APPDATA 'pi-kit/pipecat-runtime'
python -m venv $voiceVenv
& "$voiceVenv/Scripts/python.exe" -m pip --isolated install --require-hashes --only-binary=:all: --find-links .wheelhouse -r requirements-profiles-win-amd64-py312.lock
```

Run these commands from this directory, then open Pi-Kit. The splash shows the Pipecat connection status. Set up the OpenAI credential in Pi-Kit voice settings and select the modular or GPT-Live profile.

For a development profile, provision `pipecat-runtime` under `PI_KIT_DATA_DIR` (or `.pi-kit-data-desktop` by default). You can also set `PI_KIT_PIPECAT_PYTHON` to the absolute path of a trusted Python executable in an existing Pipecat virtual environment before launching Pi-Kit. Packaged builds carry the plugin and its contracts and use a provisioned runtime in the profile or in the app's resources.

For a copied development build, set `PI_KIT_PIPECAT_PLUGIN_DIR` to the absolute path of `plugins/pipecat` in the matching trusted checkout. The sidecar loads its pinned contracts from that checkout.

For manual diagnostics, run `& "$voiceVenv/Scripts/python.exe" -B -m voice_transport --profiles` from this directory. Enter the endpoint, process-start ID and one-use code in the local desktop pairing action within 60 seconds. Keep the terminal private and use Ctrl+C to stop the process.

For a temporary Voice Thread tool trace, launch the ordinary desktop app with `--voice-debug` and start a new voice session from that window. Expand **Raw / Debug** below an utterance to see observed model choices, target selection, the redacted action sent to Pi-Kit, and its reply. Work completion appears in the Work Thread. A second launch request for an already running app leaves its startup permissions as they were.

Traces are held in memory for the owning desktop run and surface. They remain available after stopping and while navigating in that run, subject to a 30-minute inactivity limit and the bounded history. The limits are eight sessions, 64 turns per session, 12 stages or 12 KiB per turn, and 64 KiB per session and history response. Traces are excluded from saved transcripts, application logs, and exports.

The Modular conversation model and the GPT-Live delegated backend can request handling of the current user turn without supplying an action or arguments. One isolated native tool selection decides the action, its operands and any intent to activate a thread. It receives the accepted user turn, bounded previous user text and applicable host-owned clarification or confirmation state. A separate destination match can select one of the thread references Pi-Kit supplied for the user's identifying phrase. Only that destination match sees the catalog metadata. It cannot change the action, its operands or activation. A contextual reference can use a proven recent thread, and a bare request uses the active thread. `answerWorkQuestion` has a separate selection restricted to the answer tool and authorized pending questions.

Pi-Kit checks the accepted turn, literal evidence, reference provenance, current project access and thread eligibility. It binds clarifications and receipts to their original operations and preserves the active thread revision for requests that use it. The local paired profile is trusted to supply microphone transcripts and interpret the user's intent. The protocol verifies the pairing and host-owned checks, and relies on the installed or manually paired profile for that interpretation. Pair only profiles you trust.

The managed desktop records `PI_KIT_WORK_ACTION` lines in `main.log`. `catalog` means the profile built an outbound provider request with the named definition. Every registered tool has its own catalog line. `selected` means the provider emitted the corresponding native call. Further lines record input binding, verification, or receipt status. The records contain no speech, arguments, or credentials. A typed request in GPT-Live checks its backend tool path independently of microphone timing.

GPT-Live binds its generation to the newest user turn present in the SDK's consumed transcript snapshot. Earlier completed conversation remains context. `bindingMissingTimes`, `bindingCrossedTurn`, and `bindingSnapshotMismatch` identify admission failures. `generationUnbound` and `callBindingMissing` distinguish generation without a turn from loss of the callback association. Physical microphone provenance and the host's accepted final remain required.

`resolveWorkRequest` is the conversation entry point for a work action. The result distinguishes `noClearInstruction` from a host-issued `missingInput` clarification. Routine tools have no UI approval step.

The isolated selection preserves literal assignment text, titles and branch names. Pi-Kit checks these values against the accepted user turn before execution.

The modular profile uses OpenAI `gpt-transcribe` for speech recognition, GPT-6 Luna by default for chat and the OpenAI Speech API for synthesis. The Speech API models in the settings are scheduled to stop on 6 January 2027. OpenAI's listed dated GPT-4.1 models are scheduled to stop on 14 January 2027. An unavailable fixed model causes the session to fail and retains the saved configuration. [OpenAI deprecations](https://developers.openai.com/api/docs/deprecations)

Both profiles resume from bounded, redacted voice history and can read the current voice thread or the selected work thread. With verified work delivery, a clear user instruction can send an assignment through the native tool path without a desktop approval. Archive, delete and the agreed worktree changes require a separate spoken action-and-target confirmation. A stored typed input without verified application stays out of the resumed model context. The app sends accepted input and audio to the configured provider. [Desktop acceptance and field checklist](../../doc/voice/evidence/T36.md)

The GPT-Live profile uses OpenAI GPT-Live for audio and a separate client-delegation model. Voice and language can be changed for the next session. The saved chat retains its chosen delegation model. The profile opens each Live session with provider storage off. Explicit playback interruption mutes immediately. It resumes on a fresh Live connection only after the provider acknowledges the old session’s closure and the local worker is idle. If this cannot be established, resume explicitly from the saved chat. [GPT-Live sessions](https://developers.openai.com/api/docs/guides/live-conversations) · [Client delegation](https://developers.openai.com/api/docs/guides/live-delegation)

## Local transport checks

The default entrypoint without `--profiles` runs the echo fixture with the smaller portable `requirements.lock`. It accepts synthetic PCM and uses no provider. The exact pairing and physical audio transport are shared with the profile entrypoint. Local contract and socket checks run from this directory.

```powershell
& "$voiceVenv/Scripts/python.exe" -B -m unittest discover -s tests -v
```

The additional profile startup and flush check needs the profile lock and `PI_KIT_TEST_PROFILES=1`. It guards the external network and never submits audio or text to a provider.

Worker outcomes use the internal Pi-Kit event journal and standard provider message inputs. A tools-disabled model pass decides whether an update matters now and writes any spoken summary in its own words. Quiet updates remain available through `get_work_updates`. Acceptance, interpretation and presentation are separate durable receipts; interrupted presentation replays the stored decision after reconnect without another model assessment. A presentation receipt records accepted provider/context submission, not proof that the user heard it. Question answers require a fresh accepted user turn; multiple pending questions require a unique thread or question reference. Natural option selection keeps the user's literal words and maps only a validated option index to the original choices.
