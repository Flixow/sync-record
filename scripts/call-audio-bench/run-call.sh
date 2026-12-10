#!/usr/bin/env bash
# run-call.sh WORK LABEL HEADPHONES(0|1) [SECONDS]: one measured call of tests/e2e/call-audio-quality.spec.ts into WORK/runs/LABEL
# (README.md in this directory). Needs E2E_CDP_URL: a Chrome started with the fake-media flags and
# --use-file-for-fake-audio-capture=WORK/input/noisy.wav. The e2e variables (LIVEKIT_E2E_BIN, E2E_PORT, ...) pass through; build first.
set -euo pipefail
work="$(cd "${1:?usage: run-call.sh WORK LABEL HEADPHONES [SECONDS]}" && pwd)"
label="${2:?label}"
headphones="${3:?headphones 0 or 1}"
seconds="${4:-66}"
: "${E2E_CDP_URL:?a Chrome whose fake microphone plays $work/input/noisy.wav}"
mkdir -p "$work/runs/$label"
cd "$(dirname "$0")/../.."
CALL_AUDIO_MEASURE=1 CALL_AUDIO_OUT="$work/runs/$label" CALL_AUDIO_HEADPHONES="$headphones" CALL_AUDIO_SECONDS="$seconds" \
  npx playwright test tests/e2e/call-audio-quality.spec.ts --workers=1 --reporter=line
