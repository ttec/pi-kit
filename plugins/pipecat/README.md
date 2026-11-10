# Pipecat voice sidecar

## Conversation profiles on Windows

Use CPython 3.12 on Windows x64. Create a dedicated virtual environment and install the pinned profile lock. Its header identifies the exact docopt wheel to place in a local wheel directory. The other dependencies are published on PyPI.

```powershell
$voiceVenv = Join-Path $env:TEMP 'pi-kit-voice-profiles-venv'
python -m venv $voiceVenv
& "$voiceVenv/Scripts/python.exe" -m pip --isolated install --require-hashes --only-binary=:all: --find-links .wheelhouse -r requirements-profiles-win-amd64-py312.lock
& "$voiceVenv/Scripts/python.exe" -B -m voice_transport --profiles
```

Run these commands from this directory. Enter the printed endpoint, process-start ID and one-use code in the local desktop pairing action within 60 seconds. Keep the terminal private. Set up the OpenAI credential in Pi-Kit voice settings and select the modular or GPT-Live profile. A lost paired connection requires restarting the process and pairing again. Use Ctrl+C to stop it.

The modular profile uses OpenAI `gpt-transcribe` for speech recognition, GPT-6 Luna by default for chat and the OpenAI Speech API for synthesis. The Speech API models in the settings are scheduled to stop on 6 January 2027. OpenAI's listed dated GPT-4.1 models are scheduled to stop on 14 January 2027. An unavailable fixed model causes the session to fail and retains the saved configuration. [OpenAI deprecations](https://developers.openai.com/api/docs/deprecations)

Both profiles resume from bounded, redacted voice history and can read the current voice chat or the selected work chat. With verified work delivery, the profile can propose exact text for the selected work target. The desktop displays the text and destination for explicit approval before sending. A stored typed input without verified application stays out of the resumed model context. The app sends confirmed input and audio to the configured provider. [Desktop acceptance and field checklist](../../doc/voice/evidence/T36.md)

The GPT-Live profile uses OpenAI GPT-Live for audio and a separate client-delegation model. Voice and language can be changed for the next session. The saved chat retains its chosen delegation model. The profile opens each Live session with provider storage off. Explicit playback interruption mutes immediately. It resumes on a fresh Live connection only after the provider acknowledges the old session’s closure and the local worker is idle. If this cannot be established, resume explicitly from the saved chat. [GPT-Live sessions](https://developers.openai.com/api/docs/guides/live-conversations) · [Client delegation](https://developers.openai.com/api/docs/guides/live-delegation)

## Local transport checks

The default entrypoint without `--profiles` runs the echo fixture with the smaller portable `requirements.lock`. It accepts synthetic PCM and uses no provider. The exact pairing and physical audio transport are shared with the profile entrypoint. Local contract and socket checks run from this directory.

```powershell
& "$voiceVenv/Scripts/python.exe" -B -m unittest discover -s tests -v
```

The additional profile startup and flush check needs the profile lock and `PI_KIT_TEST_PROFILES=1`. It guards the external network and never submits audio or text to a provider.
