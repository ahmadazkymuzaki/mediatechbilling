#!/usr/bin/env bash
# Installs OCR deps ONLY into the project venv (never system python).
set -euo pipefail
APP="${1:-/www/wwwroot/mediatechbilling}"
VENV="$APP/.venv-ocr"
[ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
"$VENV/bin/python" -m pip install -r "$APP/requirements-ocr.txt"
mkdir -p "$APP/data/ocr_models"
"$VENV/bin/python" -c "import onnxruntime, rapidocr_onnxruntime; print('rapidocr OK')"
"$VENV/bin/python" -c "import paddleocr; print('paddleocr OK')" || echo "paddleocr unavailable -> worker uses RapidOCR (PP-OCRv4 ONNX)"
grep -q " avx" /proc/cpuinfo && echo "CPU AVX: yes" || echo "CPU AVX: NO (paddle skipped, RapidOCR used)"
cd "$APP" && node scripts/check-ocr-health.js
