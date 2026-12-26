#!/usr/bin/env python3
"""Small local OpenAI-compatible TTS gateway for sherpa-onnx VITS."""
from __future__ import annotations

import os
import wave
from array import array
from pathlib import Path

import sherpa_onnx
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel


ROOT = Path(os.environ.get("CCNEED_DIVE_MODEL_ROOT", "models/cache"))
MODEL_DIR = Path(os.environ.get("CCNEED_DIVE_TTS_MODEL_DIR", ROOT / "vits-melo-tts-zh_en"))
NUM_THREADS = int(os.environ.get("CCNEED_DIVE_TTS_THREADS", "2"))


class SpeechRequest(BaseModel):
    model: str = "vits-melo-tts-zh_en"
    input: str
    voice: str | None = None
    response_format: str = "wav"
    speed: float = 1.0


def build_tts() -> sherpa_onnx.OfflineTts:
    config = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            vits=sherpa_onnx.OfflineTtsVitsModelConfig(
                model=str(MODEL_DIR / "model.onnx"),
                lexicon=str(MODEL_DIR / "lexicon.txt"),
                tokens=str(MODEL_DIR / "tokens.txt"),
            ),
            provider="cpu",
            num_threads=NUM_THREADS,
        ),
        rule_fsts=",".join(str(MODEL_DIR / name) for name in ("date.fst", "number.fst", "phone.fst")),
    )
    if not config.validate():
        raise RuntimeError(f"invalid sherpa-onnx TTS config under {MODEL_DIR}")
    return sherpa_onnx.OfflineTts(config)


app = FastAPI(title="ccneed-dive local TTS")
tts: sherpa_onnx.OfflineTts | None = None


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "model": str(MODEL_DIR)}


@app.post("/v1/audio/speech")
def speech(request: SpeechRequest) -> Response:
    global tts
    if request.response_format not in {"wav", "pcm"}:
        raise HTTPException(status_code=400, detail="local sherpa server emits wav or pcm")
    try:
        if tts is None:
            tts = build_tts()
        generation = sherpa_onnx.GenerationConfig()
        generation.sid = int(request.voice) if request.voice and request.voice.isdigit() else 0
        generation.speed = request.speed
        audio = tts.generate(request.input, generation)
        if not audio.samples:
            raise RuntimeError("sherpa-onnx returned empty audio")
        pcm = array("h", (max(-32768, min(32767, int(sample * 32767))) for sample in audio.samples))
        if request.response_format == "pcm":
            return Response(pcm.tobytes(), media_type="audio/pcm")
        from io import BytesIO

        output = BytesIO()
        with wave.open(output, "wb") as writer:
            writer.setnchannels(1)
            writer.setsampwidth(2)
            writer.setframerate(audio.sample_rate)
            writer.writeframes(pcm.tobytes())
        return Response(output.getvalue(), media_type="audio/wav")
    except Exception as error:  # pragma: no cover - exercised on the model host
        raise HTTPException(status_code=500, detail=str(error)) from error


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.environ.get("CCNEED_DIVE_TTS_HOST", "127.0.0.1"), port=int(os.environ.get("CCNEED_DIVE_TTS_PORT", "8100")))
