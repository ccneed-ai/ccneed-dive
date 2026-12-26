# Start local voice services

The JavaScript runtime already speaks OpenAI-compatible speech HTTP. After the
model cache is prepared, run a local ASR service and a local TTS service, then
use the normal `HttpSpeechRecognizer` and `HttpSpeechSynthesizer` adapters.

## ASR with SenseVoiceSmall

FunASR provides the local OpenAI-compatible transcription endpoint:

```bash
funasr-server --model sensevoice --device cpu --port 8000
```

The endpoint is `http://127.0.0.1:8000/v1/audio/transcriptions`.

## TTS with sherpa-onnx

The model archive contains `model.onnx`, `lexicon.txt`, `tokens.txt`, and the
normalization FST files. Use the sherpa-onnx offline TTS executable or its
Python API to expose a small local `/v1/audio/speech` endpoint. The model
metadata in `models/local-voice.json` records the exact archive and language
scope.

For an application that already has a TTS gateway, no extra server is needed.
Point `CCNEED_DIVE_TTS_ENDPOINT` at that gateway and keep the same
`HttpSpeechSynthesizer` interface.

This repository also includes a small local gateway:

```bash
python3 scripts/local_tts_server.py
```

It exposes `http://127.0.0.1:8100/v1/audio/speech` and returns WAV or PCM.
Set `CCNEED_DIVE_TTS_ENDPOINT=http://127.0.0.1:8100/v1` before constructing
the voice adapters.
