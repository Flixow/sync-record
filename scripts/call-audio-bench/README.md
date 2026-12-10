# Call audio bench

Measures what the other side of a conversation hears from a noisy microphone, and what the sender's own recording holds, with
numbers (noise floor, hiss, SNR, DNSMOS) and listenable clips. Results and decisions: `docs/call-audio.md`.

Everything lives in one work directory `WORK` outside the repository (inputs, models, runs, clips); nothing of it is committed.

## Setup

```sh
python -m venv WORK/venv && WORK/venv/bin/pip install -r scripts/call-audio-bench/requirements.txt
scripts/call-audio-bench/fetch.sh WORK             # speech (CC BY 4.0) and the DNSMOS models (CC BY 4.0), checked by sha256
WORK/venv/bin/python scripts/call-audio-bench/make_input.py WORK   # WORK/input/{clean,noisy,noise-only}.wav, deterministic
npm run build                                       # the e2e server serves dist/
```

`noisy.wav` is 31 s of speech at the level of a raw microphone (peaks -12 dBFS, RMS -27 dBFS) plus a steady hiss of a noisy
microphone or preamp: pink noise at -52 dBFS, white noise above 2 kHz at -50 dBFS and a fan band (80 to 400 Hz) at -56 dBFS, together
-47.3 dBFS RMS.

The browser is a Chrome whose fake microphone plays that file, with the fake-media flags of the e2e README:

```sh
google-chrome --headless=new --remote-debugging-port=9222 --user-data-dir="$(mktemp -d)" \
  --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --autoplay-policy=no-user-gesture-required \
  --use-file-for-fake-audio-capture=WORK/input/noisy.wav
export E2E_CDP_URL=http://127.0.0.1:9222
```

## A measured call

```sh
scripts/call-audio-bench/run-call.sh WORK after-hp 1     # sender with the headphones toggle ticked
scripts/call-audio-bench/run-call.sh WORK after-nohp 0   # without
WORK/venv/bin/python scripts/call-audio-bench/analyze.py WORK after-hp after-nohp
```

`run-call.sh` runs `tests/e2e/call-audio-quality.spec.ts` (skipped unless `CALL_AUDIO_MEASURE=1`, which the script sets): the sender
"Michal" (host) and the receiver "Daniel" are two profiles of that browser in one LiveKit room; the sender records a take while
speaking for 66 s. It writes `WORK/runs/LABEL/received.webm` (what the receiver's page plays, captured as lossless PCM),
`recorded.webm` (the sender's uploaded microphone track) and `stats.json` (sender and receiver WebRTC statistics, the captures the
sender's page opened and their settings).

`analyze.py` prints one JSON line per signal and writes 30 s clips (48 kHz WAV, starting where the spoken passage starts) to
`WORK/clips`. No sample alignment: every number comes from the signal itself, after its first 2 s, in 20 ms frames:

| number | meaning |
| --- | --- |
| `floor_dbfs` | RMS of the quietest 10 % of frames (the pauses between words) |
| `hiss_4k_dbfs` | RMS above 4 kHz in those same frames |
| `speech_dbfs` | RMS of the loudest 40 % of frames |
| `snr_db` | speech minus floor |
| `SIG`, `BAK`, `OVRL`, `P808` | DNSMOS P.835 (speech, background, overall) and P.808 on the 30 s clip, 1 to 5, higher is better |
| `sent_kbps`, `sent_track`, `concealed_pct` | the sender's audio bitrate, the published track's channels and rate, the receiver's concealed samples |

The clean passage itself scores SIG 3.56, BAK 4.21, OVRL 3.36: that is the ceiling of this input.

## The browser's own processing, without a call

```sh
CDP_URL=$E2E_CDP_URL node scripts/call-audio-bench/apm-variants.mjs WORK/apm 35
WORK/venv/bin/python scripts/call-audio-bench/measure_wav.py WORK --rnnoise WORK/apm/*.webm
```

`apm-variants.mjs` records the fake microphone through each combination of `echoCancellation`, `noiseSuppression` and
`autoGainControl` (and through the call's limiter); the `*-rnnoise` variants also run it through the same RNNoise worklet and
WebAssembly the app ships (from `node_modules/@sapphi-red/web-noise-suppressor`), in the browser. `measure_wav.py` measures any file
the same way; with `--rnnoise` it also runs it through RNNoise offline (pyrnnoise, the xiph model). The offline model and the shipped
WebAssembly build do not behave the same (the shipped one takes 3-4 dB of level and leaves more residual noise without the browser's
suppressor in front), so decide on the in-browser variants.
