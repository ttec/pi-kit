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

The modular profile uses OpenAI `gpt-transcribe` for speech recognition, GPT-6 Luna by default for chat and the OpenAI Speech API for synthesis. The Speech API models in the settings are scheduled to stop on 6 January 2027. OpenAI's listed dated GPT-4.1 models are scheduled to stop on 14 January 2027. An unavailable fixed model causes the session to fail and retains the saved configuration. [OpenAI deprecations](https://developers.openai.com/api/docs/deprecations)

Both profiles resume from bounded, redacted voice history and can read the current voice chat or the selected work chat. With verified work delivery, the profile can propose exact text for the selected work target. The desktop displays the text and destination for explicit approval before sending. A stored typed input without verified application stays out of the resumed model context. The app sends confirmed input and audio to the configured provider. [Desktop acceptance and field checklist](../../doc/voice/evidence/T36.md)

The GPT-Live profile uses OpenAI GPT-Live for audio and a separate client-delegation model. Voice and language can be changed for the next session. The saved chat retains its chosen delegation model. The profile opens each Live session with provider storage off. Explicit playback interruption mutes immediately. It resumes on a fresh Live connection only after the provider acknowledges the old session’s closure and the local worker is idle. If this cannot be established, resume explicitly from the saved chat. [GPT-Live sessions](https://developers.openai.com/api/docs/guides/live-conversations) · [Client delegation](https://developers.openai.com/api/docs/guides/live-delegation)

## Local transport checks

The default entrypoint without `--profiles` runs the echo fixture with the smaller portable `requirements.lock`. It accepts synthetic PCM and uses no provider. The exact pairing and physical audio transport are shared with the profile entrypoint. Local contract and socket checks run from this directory.

```powershell
& "$voiceVenv/Scripts/python.exe" -B -m unittest discover -s tests -v
```

The additional profile startup and flush check needs the profile lock and `PI_KIT_TEST_PROFILES=1`. It guards the external network and never submits audio or text to a provider.
