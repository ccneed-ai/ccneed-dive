#!/usr/bin/env bash
set -euo pipefail

# Run this script on the approved model host. It downloads weights only. The
# ccneed-dive repository keeps metadata and launch configuration, not weights.
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODEL_ROOT="${CCNEED_DIVE_MODEL_ROOT:-${ROOT_DIR}/models/cache}"
mkdir -p "${MODEL_ROOT}"

python3 -m pip install --upgrade "funasr-onnx>=0.4.12" "modelscope>=1.38.1" "sherpa-onnx"

MODEL_ROOT="${MODEL_ROOT}" python3 - <<'PY'
import os
from modelscope import snapshot_download

root = os.environ["MODEL_ROOT"]
snapshot_download("iic/SenseVoiceSmall-onnx", cache_dir=os.path.join(root, "modelscope"))
PY

TTS_DIR="${MODEL_ROOT}/vits-melo-tts-zh_en"
if [[ ! -f "${TTS_DIR}/model.onnx" ]]; then
  archive="${MODEL_ROOT}/vits-melo-tts-zh_en.tar.bz2"
  curl --fail --location --retry 3 --output "${archive}" \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-melo-tts-zh_en.tar.bz2"
  tar --extract --bzip2 --file "${archive}" --directory "${MODEL_ROOT}"
  rm -f "${archive}"
fi

echo "Local voice model cache is ready at ${MODEL_ROOT}"
