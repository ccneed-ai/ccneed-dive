# Local voice models

This directory contains model metadata and reproducible download instructions.
Model weights are intentionally excluded from Git because they are large and
each upstream model has its own license and attribution requirements.

The default Chinese-first pair is:

- `sensevoice-small-onnx` for Chinese/English/Cantonese/Japanese/Korean ASR
- `vits-melo-tts-zh_en` for Chinese and English TTS

Run `scripts/download-local-voice-models.sh` on the approved model host. The
script stores weights under `models/cache/`, which is ignored by Git. Then run
the local speech services and point `CCNEED_DIVE_STT_ENDPOINT` and
`CCNEED_DIVE_TTS_ENDPOINT` at their local OpenAI-compatible HTTP endpoints.

The repository does not claim a quality benchmark until the selected host has
downloaded the exact artifacts and run the included Chinese/English smoke set.
