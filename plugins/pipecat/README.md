# Local audio echo sidecar

The echo process validates the local audio transport with synthetic PCM. Run it from this directory with Python 3.12 in a dedicated virtual environment.

```powershell
$voiceVenv = Join-Path $env:TEMP 'pi-kit-voice-echo-venv'
python -m venv $voiceVenv
& "$voiceVenv/Scripts/python.exe" -m pip --isolated install --index-url https://pypi.org/simple --require-hashes --only-binary=:all: -r requirements.lock
& "$voiceVenv/Scripts/python.exe" -B -m voice_transport
```

On macOS and Linux, create the virtual environment in a temporary directory and use its `bin/python` executable in both commands. The process listens on one assigned `127.0.0.1` port and displays a setup bundle with an endpoint, process-start ID and one-use code. Keep the terminal private. Enter the bundle through the authenticated local desktop pairing action within 60 seconds. The desktop integration owns that action. The scratch test below exercises it against a real backend and process without a user profile.

The backend checks a nonce-bound proof of process origin before sending the pairing code on `/control`. Successful pairing keeps one physical control socket open for that process start. For each current live session, the desktop obtains a short-lived grant from the backend and sends it as the first text message on the exact backend stream endpoint. The backend binds and admits a separate physical `/audio` connection on the sidecar. A retired desktop connection requires a fresh grant. A lost control socket requires stopping and launching the sidecar again, then pairing with the new bundle. Use Ctrl+C to stop the process.

The echo process forwards ordered capture back as playback when both directions are negotiated. It validates the generated C-A handshake, binding, header and stream control schemas used by the sidecar. Nested C-0 session references are validated through those generated schemas. Standalone C-0 and unconsumed C-A helpers are disabled. C-P, C-L and C-H artifacts are pinned for future adapters. Provider, chat history, tool, work and delivery operations stay disabled here. The process uses no model credentials or recorded audio.

## Scratch verification

Run the Python contract vectors and real local socket tests from this directory.

```powershell
& "$voiceVenv/Scripts/python.exe" -B -m unittest discover -s tests -v
```

From `apps/backend`, point `PI_KIT_TEST_PYTHON` at the absolute path of this virtual environment's interpreter. The test launches the sidecar itself and captures its setup bundle in memory.

```powershell
node ../../node_modules/vitest/vitest.mjs run --config vitest.config.mts --maxWorkers=2 --testTimeout=30000 src/voice/voice-live.service.spec.ts src/voice/audio-relay.spec.ts src/voice/audio-socket.spec.ts src/app/http-body.spec.ts
```
