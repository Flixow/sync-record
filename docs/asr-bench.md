# ASR bench

How speech recognition speed, memory and quality are measured for the transcript job, what has been measured so far, and what has not.
The tool is `scripts/asr-bench/` (README there: manifest format, commands, flags); `scripts/bench-transcribe.ts` runs the product's own
`transcribe` job on the same manifest.

## Methodology

- `bench.py` benchmarks engines and models directly, not the product code, so the process structure is a setting: `sequential` (a fresh
  process per track, model loaded each time: the old product), `parallel-tracks` (one process per track, concurrent), `persistent` (one
  process, model loaded once), `batched` (BatchedInferencePipeline), `workers` (one process, one model with `num_workers=W`, W threads
  decoding the chunk batches of all tracks concurrently: what the product does now).
- Same energy VAD, 28 s chunking and word time mapping as `scripts/asr-spike/harness.py`, imported from it, decoding with beam 1, no
  conditioning on previous text, word timestamps. Numbers compare with the earlier spike.
- Per run: wall of the whole run, stage times (process startup, model load, decode to PCM, VAD and chunking, ASR), RTF on audio seconds and
  on speech seconds, peak RSS of the process tree, loadavg before and after, cold run (repeat 1) against the median of the repeats.
- Peak RSS: each process reports its own `VmHWM`; concurrent processes add up; the parent also polls the tree every 0.2 s and the larger value wins.
- Quality with a reference: WER and CER (jiwer) on normalised text, onset accuracy (share of reference words within 100 ms), long gaps of
  more than 4 s inside reference speech.
- Runs are flagged `noisy` when loadavg1 before the run exceeded nproc/2. The numbers of such runs are not clean.

## Gates

Per config, against the baseline (turbo, int8, sequential, 4 threads, same machine):

| gate | rule |
|---|---|
| WER | at most baseline + 1.0 point absolute |
| onset | at least 70 % of reference words within 100 ms |
| memory | peak RSS of the process tree under `--rss-limit-mb` (default 4000) |
| speed | 0.04 s per audio second (whole-run wall over summed track audio) |

## Results: synthetic Polish TTS, speed regression only

**This is espeak-ng text to speech, not human speech. The WER and CER below say nothing about the accuracy on real voices; they only show that
every structure produces the same transcript. Use the table for speed and memory plumbing, not for choosing a model.**

Fixture: `make_synthetic.py --sentences 25` (seed 7): 2 tracks of 304 s, 25 sentences per speaker alternating, text-only reference (no word times, so no onset figure).
Command:

```sh
ASR_PYTHON=<venv python> HF_HOME=$TMPDIR/hf python scripts/asr-bench/bench.py --data $TMPDIR/synth25 \
    --model base,small --threads 4 --structure sequential,persistent,parallel-tracks,workers --workers 2 --repeat 3
```

Machine: AMD EPYC-Genoa, 12 cores, 23452 MB, faster-whisper 1.2.1, ctranslate2 4.9.1, int8. **The node was shared and busy: loadavg1 before
the runs was 35 to 56 for the base rows and 8 to 20 for the small rows (12 cores), at the start of the matrix 42.7, at the end 10.3. Every
run is flagged noisy (3/3). Treat all timings as rough; the base `sequential` row is the clearest case (runs of 13.8 s, 46.5 s and 37.8 s,
median 37.8 s).** An earlier run of the same matrix without `workers` was just as noisy (one small `sequential` run took 137.6 s) and is not used.

Median of 3 runs per config, one session of 2 tracks (608 s of audio in total). Stage columns are worker-seconds summed over processes and tracks;
for `workers` the ASR column is the wall of the concurrent ASR phase.

| config | wall s | run 1 wall s | startup s | load s | decode s | VAD s | ASR s | RTF audio | RTF wall | RTF speech | RTF 1st/later track | peak RSS MB | loadavg1 before |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| base sequential | 37.8 | 13.8 | 0.2 | 1.7 | 0.4 | 0.1 | 34.1 | 0.0561 | 0.0621 | 0.1238 | - | 415 | 39.9 |
| base persistent | 16.5 | 24.5 | 0.1 | 0.8 | 0.4 | 0.0 | 15.0 | 0.0247 | 0.0271 | 0.0546 | 0.022/0.027 | 424 | 55.5 |
| base parallel-tracks | 9.8 | 11.4 | 0.2 | 1.5 | 0.5 | 0.0 | 16.7 | 0.0275 | 0.0162 | 0.0607 | - | 822 | 44.3 |
| base workers (W=2) | 9.0 | 9.0 | 0.1 | 0.7 | 0.3 | 0.0 | 7.8 | 0.0128 | 0.0149 | 0.0283 | - | 575 | 35.0 |
| small sequential | 32.4 | 33.3 | 0.1 | 2.5 | 0.3 | 0.0 | 29.0 | 0.0477 | 0.0533 | 0.1052 | - | 697 | 20.1 |
| small persistent | 29.7 | 30.6 | 0.1 | 1.3 | 0.3 | 0.0 | 27.8 | 0.0457 | 0.0489 | 0.1007 | 0.043/0.048 | 697 | 10.2 |
| small parallel-tracks | 17.6 | 17.6 | 0.2 | 2.5 | 0.3 | 0.0 | 30.4 | 0.0500 | 0.0289 | 0.1103 | - | 1394 | 8.2 |
| small workers (W=2) | 19.5 | 19.0 | 0.1 | 1.2 | 0.3 | 0.0 | 17.6 | 0.0289 | 0.0320 | 0.0638 | - | 953 | 9.0 |

All 8 configs gave the same words per model (base 597 words, WER 55.87 %, CER 18.99 %; small 539 words, WER 19.74 %, CER 5.84 %), 1 and 2
long gaps and no empty reference span respectively. Gate verdicts of this run: peak RSS passes everywhere (limit 4000 MB); the speed gate
(0.04 on wall RTF) failed for base `sequential`, small `sequential` and small `persistent`, and passed for the others, which on this noisy node is
weak evidence; WER and onset gates are `n/a` (no turbo baseline, no word times), so no config is `PASS`.

What the table does show, with that caveat: `workers` is a single process holding one copy of the weights (small: 953 MB against 1394 MB for two processes),
and its wall was the lowest or close to the lowest in both model groups; `parallel-tracks` spends the same amount of model memory twice.

## Results: turbo, synthetic Polish TTS

Same fixture (608 s of audio, 2 tracks), turbo `deepdml/faster-whisper-large-v3-turbo-ct2`, int8, 4 threads, 2 repeats, medians. The node was shared:
loadavg1 before the runs was 5 to 9 for this table (12 cores). Still TTS: the words are identical in every row (WER 6.33 %, 537 words), which only shows that
no structure changes the transcript.

| config | wall s | RTF wall | peak RSS MB | model load s |
|---|---|---|---|---|
| sequential (old: fresh process per track) | 93.0 | 0.153 | 1731 | 13.9 |
| persistent (one process, model loaded once) | 85.9 | 0.141 | 1708 | 6.4 |
| parallel-tracks (two processes) | 51.6 | 0.085 | 3415 | 7.6 |
| workers W=2 (one process, `num_workers=2`, what the product does now) | 51.3 | 0.084 | 1683 | 2.9 |

One copy of the weights with two decoders is as fast as two processes (1.8x the old structure) at half the memory. The speed gate (0.04) is **not** reached
with turbo by structure alone (0.084); it stays open for a smaller model or another engine.

### The product's transcript job, before and after

`scripts/bench-transcribe.ts --manifest ... --repeat 2`, whole `transcribe` job (conform excluded), same fixture and model, peak RSS summed over the process tree:

| code | job wall s (runs) | peak RSS MB | words |
|---|---|---|---|
| before (`feat/syncrecord-v1` at `ca499ca`): process per batch, 2 threads of 4 | 93.9, 90.6 | 1678 | 536 |
| after, load 14 to 24 | 61.3, 71.1 | 1743 | 536 |
| after, load 12 to 15 | 55.9, 58.7 | 1729 | 536 |

The "before" runs were taken at loadavg1 of about 8, the "after" runs at a busier node, so the gain (about 1.4x to 1.7x on the job) is if anything understated.
One earlier "after" run at loadavg1 above 29 took 159 s: another tenant's load, which this node cannot exclude; it is not used.
`ASR_TIERS.workerBytes` (what a further decoder adds on top of the shared weights) was set from these runs with a margin of about 2x: turbo +65 MB
(1743 against 1678 MB), small +256 MB and base +150 MB in the `workers` rows above, set to 512, 512 and 256 MiB. Real long recordings may need more activations, so the margin stays.

## Not measured yet

- Real conversation material (3 sessions of about 10 minutes, one with a quiet microphone) with hand-corrected references: no WER, CER, onset
  or missing-sentence figure on real voices exists yet, so the WER and onset gates cannot be evaluated.
- `medium` and larger models; turbo is measured above on the synthetic fixture only.
- `medium`, `int8_float32`, `float32`, other thread counts (2, 8, 12), the `batched` structure and `--chunks-per-call` (the old helper per batch) at scale.
- A quiet signal through the VAD (`make_synthetic.py --quiet-db`) was not run.
- whisper.cpp and sherpa-onnx Parakeet: the harness reaches them through `scripts/asr-spike/harness.py`, but neither was installed on the node used, so they were not run.
- Mac (Apple Silicon): same script, different machine, results merged with `--merge`; not run. The Mac code path (`ps` instead of `/proc` for memory) is untested.
- Cold start after a reboot (model files not in the page cache) and the first download of a model.
