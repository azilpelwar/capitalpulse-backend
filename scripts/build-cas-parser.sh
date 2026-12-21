#!/usr/bin/env bash
# Build the CAS parser Lambda bundle (Python 3.12, x86_64, Amazon Linux 2023
# so manylinux_2_28 wheels are fine) without Docker:
# pip downloads Linux wheels for the Lambda runtime, whatever machine runs this.
# Output: .build/cas-parser.zip (referenced by serverless.yml, function casParser).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/python/cas_parser"
OUT="$ROOT/.build/cas-parser"
ZIP="$ROOT/.build/cas-parser.zip"
PYTHON="${PYTHON:-python3}"

rm -rf "$OUT" "$ZIP"
mkdir -p "$OUT"

"$PYTHON" -m pip install \
  --quiet \
  --target "$OUT" \
  --platform manylinux2014_x86_64 \
  --platform manylinux_2_28_x86_64 \
  --implementation cp \
  --python-version 3.12 \
  --only-binary=:all: \
  --no-compile \
  -r "$SRC/requirements.txt"

cp "$SRC/handler.py" "$OUT/"

# Not needed at runtime.
find "$OUT" -type d \( -name '__pycache__' -o -name 'tests' \) -prune -exec rm -rf {} +
rm -rf "$OUT/bin"

(cd "$OUT" && zip -q -r -9 "$ZIP" .)
echo "Built $ZIP ($(du -h "$ZIP" | cut -f1))"
