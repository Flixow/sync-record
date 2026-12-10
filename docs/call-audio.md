# Call audio (S-1218)

A guest's microphone hissed badly in a SyncRecord call; Google Meet, right after, with the same people and hardware, sounded close to
studio quality. This is what caused it, what changed, and the measurements behind both. The bench that produced every number here is
`scripts/call-audio-bench/` (its README says how to run it again).

## Cause

The call sent a different microphone signal depending on the headphones toggle (ADR 0001, D9), at 18cdc26:

- `src/web/lib/call-capture.ts:34-39` (`planMic`): headphones → route `raw-clone`, a clone of the **recorded** microphone.
- `src/web/lib/devices.ts:24-28` (`openMic`): the recorded microphone is opened raw on purpose (`echoCancellation`, `noiseSuppression`,
  `autoGainControl` all false), because post-production wants the master untouched.
- `src/web/lib/room.ts:1087-1091` and `src/web/lib/headphones.ts:14,49`: the toggle is pre-set from device names (AirPods, Headset,
  Buds…), so a participant could be on the raw route without ticking anything; `room.ts:695-701` (`wishForCall`) hands the clone to the
  call.
- `src/web/lib/call-audio-graph.ts` then put the user's mic gain (up to 1000 %, S-0866) in front of it: a quiet raw microphone made
  louder by hand makes its hiss louder by the same amount.

So with headphones the others heard the raw microphone: no noise suppression, no auto gain, the preamp hiss as it was, and Opus DTX
switching between the hiss and comfort noise in every pause (audible as pumping; the spectrogram of the received clip shows the
hiss band switching on and off). Without headphones the call already sent a processed capture and sounded much cleaner. Meet always
processes the microphone (echo cancellation, noise suppression, auto gain) and adds its own ML noise suppression on top
**[INFERENCE: Meet's pipeline is not inspectable; Google documents the ML noise cancellation; Meet could not be run from this
environment]**. Whether Michał's toggle was ticked is not known from here **[INFERENCE: his headset name matches the auto guess, and
the symptoms match the raw route exactly]**.

Secondary, measured and fixed too:

- `call-audio-graph.ts:68`: the sound stage's `AudioContext` ran at the output device's rate (44.1 kHz measured), so every sample was
  resampled twice on the way to the 48 kHz encoder.
- `call-audio-graph.ts:87`: the stage's destination had two channels, so the voice was published and encoded as stereo (left and right
  differed by up to 0.06 after encoding).

Looked at and **not** a cause:

- **getUserMedia**: the processed capture asked for the right constraints; Chrome 156 reported them applied.
- **Shared vs separate capture**: Chrome kept the raw and processed captures of one device separate in every run (the recorded track's
  settings stayed `echoCancellation/noiseSuppression/autoGainControl: false`).
- **Opus and LiveKit presets** (`src/web/lib/call.ts:315-321`): LiveKit's `music` preset, 48 kbps target, DTX and RED. On the wire
  56-72 kbps with RED, no loss on localhost; the SFU offers `maxaveragebitrate=510000;stereo=1;usedtx=1;useinbandfec=1`. Plenty for
  speech; unchanged.
- **Receive path**: per-person and master volume are plain gains; concealed samples stayed at 0.04-0.25 %.

## Fix

- The call **always** sends the separate processed capture (echo cancellation, noise suppression, auto gain), with or without
  headphones. The raw clone remains only as the latch where the browser shared the processing with the recorded track.
- **RNNoise** (`src/web/lib/call-denoiser.ts`, xiph RNNoise compiled to WebAssembly, run in an AudioWorklet, served from this origin)
  sits in the sound stage after the browser's noise suppression and before the gain, with 6 dB of make-up gain for the level it
  takes. A switch in Sound ("Noise suppression" / „Tłumienie szumów", on by default, kept between sessions) routes around it at once.
  If it cannot load (no AudioWorklet or WebAssembly, an error, or over 3 s) the call runs without it and the switch says so.
- The stage runs at 48 kHz and publishes one channel.
- Mic gains saved before the change are dropped once: they were set to make up for the raw route.
- The recorded microphone is not touched.

## Measurements

Chrome 156 headless, LiveKit 1.13.11 on localhost, the fake microphone a 91 s Polish speech recording (Wikimedia Commons, CC BY 4.0)
with a steady preamp hiss, pink noise and a fan rumble mixed in at 24.6 dB SNR (`make_input.py`). "Received" is what another
participant's browser records from the remote track; "recorded" is the sender's own recording. Levels over everything after the first
2 s in 20 ms frames: floor = the quietest 10 % of frames (the pauses), hiss = above 4 kHz in those frames, speech = the loudest 40 %;
DNSMOS (Microsoft, P.835 SIG/BAK/OVRL and P.808) over a 30 s clip aligned to the start of the passage. Clean speech scores SIG 3.56,
BAK 4.21, OVRL 3.36, P.808 3.83 here: that is the ceiling.

| signal | speech dBFS | noise floor dBFS | hiss > 4 kHz dBFS | SNR dB | SIG | BAK | OVRL | P.808 | kbps |
|---|---|---|---|---|---|---|---|---|---|
| noisy microphone (input) | -23.2 | -47.8 | -49.9 | 24.6 | 3.57 | 3.37 | 2.95 | 2.99 | |
| before, headphones: received | -21.6 | -51.8 | -57.3 | 30.3 | 3.49 | 3.44 | 2.94 | 3.00 | 72.1 |
| before, no headphones: received | -18.5 | -67.5 | -72.4 | 49.0 | 3.16 | 3.94 | 2.88 | 3.76 | 68.4 |
| processed capture only (48 kHz mono), headphones | -18.4 | -67.8 | -72.6 | 49.4 | 3.06 | 3.93 | 2.79 | 3.76 | 69.2 |
| RNNoise with browser NS **off** (not shipped), headphones | -26.2 | -81.3 | -92.2 | 55.1 | 3.37 | 4.16 | 3.15 | 3.40 | 64.2 |
| RNNoise with browser NS **off** (not shipped), no headphones | -26.1 | -81.8 | -92.0 | 55.7 | 3.42 | 4.14 | 3.19 | 3.37 | 56.3 |
| browser NS + RNNoise, 3 dB make-up (interim), headphones | -21.7 | -89.0 | -96.7 | 67.3 | 3.21 | 4.16 | 3.03 | 3.66 | 63.7 |
| browser NS + RNNoise, 3 dB make-up (interim), no headphones | -21.6 | -89.7 | -97.4 | 68.1 | 3.25 | 4.15 | 3.05 | 3.72 | 67.4 |
| **after (shipped, 6 dB make-up), headphones: received** | -19.1 | -85.3 | -94.0 | 66.1 | 3.14 | 4.13 | 2.95 | 3.75 | 57.5 |
| **after (shipped, 6 dB make-up), no headphones: received** | -19.2 | -88.3 | -96.9 | 69.1 | 3.14 | 4.09 | 2.93 | 3.74 | 56.8 |
| recorded, every run before and after | -23.0 to -23.4 | -48.5 | -50.9 | 25.1-25.4 | 3.56-3.58 | 3.39-3.45 | 2.96-3.00 | 3.04-3.05 | |

With headphones (Michał's likely route) the received noise floor drops from -51.8 to -85.3 dBFS (34 dB), the hiss band from -57.3 to
-94.0 dBFS, BAK rises from 3.44 to 4.13 and P.808 from 3.00 to 3.75; the received speech level is that of the processed route without
RNNoise (-19.1 against -18.4 dBFS). Without headphones the floor drops by 21 dB against before and BAK rises from 3.94 to 4.09, at the same
P.808. SIG (the voice itself) is 3.14 against 3.49 on the raw route: every noise suppressor, the browser's included, takes some voice
with the noise, and DNSMOS's overall score weighs that against the hiss it no longer hears. Identical runs differ by up to 0.2 in SIG
(a second headphone run with the same build scored 2.93): read DNSMOS differences under that as noise. The recording is the same file
before and after.

### The browser's processing and RNNoise, without a call

`apm-variants.mjs`, 33-66 s of the same input, recorded locally in the browser (no Opus):

| variant | speech dBFS | floor dBFS | SIG | BAK | OVRL | P.808 |
|---|---|---|---|---|---|---|
| raw | | | 3.59 | 3.40 | 2.98 | 2.98 |
| echo cancellation + auto gain | | | 3.60 | 3.40 | 2.98 | |
| echo cancellation + auto gain + limiter | -20.2 | -47.1 | 3.56 | 3.26 | 2.88 | 2.98 |
| echo cancellation + noise suppression + auto gain | -21.6 | -65.7 | 3.29 | 3.92 | 2.98 | 3.75 |
| raw + RNNoise (app's WebAssembly) | -27.7 | -80.5 | 3.47 | 4.15 | 3.24 | 3.52 |
| echo cancellation + auto gain + RNNoise (app's WebAssembly) | -26.3 | -77.6 | 3.46 | 4.15 | 3.23 | 3.49 |
| **echo cancellation + noise suppression + auto gain + RNNoise (app's WebAssembly)** | -25.2 | -94.4 | 3.39 | 4.18 | 3.18 | 3.82 |

The browser's noise suppression alone costs voice (SIG 3.59 → 3.29) and leaves a hiss floor (BAK 3.92). RNNoise in its place keeps a
little more voice (SIG 3.46) but lets more noise through (P.808 3.49). Both together remove the most (floor -94 dBFS, P.808 3.82, close to
the clean 3.83) and keep the capture the same whether RNNoise runs or not, so they are stacked. Here RNNoise takes 3.6 dB of speech
level and 2.7 dB of peak; in a call (through Opus and the receiver) it took more, 6.3 dB of speech and 7.2 dB of peak (a run with 3 dB
of make-up arrived 3 dB under the runs without RNNoise), so the stage adds 6 dB back. An offline run of RNNoise (pyrnnoise) on the raw input scored SIG 3.46, BAK 4.11, P.808 3.62:
the shipped WebAssembly build behaves a bit differently, so the decision rests on the in-browser numbers.

## Clips

30 s, 48 kHz WAV, in the case's artifact `call-audio-clips`: the noisy microphone, what the others received before and after (with
and without headphones), and the sender's recording before and after (identical by design).

## Open

- Real hardware: the input is a synthetic mix of real speech and hiss; a real preamp, room and Bluetooth headset were not measured.
- Meet's numbers: not measured (no Meet access here); its pipeline is inferred.
- The level monitor (D9) still reads the call's capture before RNNoise; that capture has browser noise suppression on, as before.
