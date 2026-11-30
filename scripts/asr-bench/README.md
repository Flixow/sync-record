# ASR bench

Speed, memory and quality matrix for speech recognition on real two-person Polish conversations. It benchmarks engines and models
directly, so the old product structure (a fresh python process per call, tracks one after another) and the new ones (parallel
tracks, a persistent worker, batched decoding) are just values of `--structure`.

Everything is local. Real recordings and reference transcripts never go into git and never to a cloud or paid API; the only
network use is the free Hugging Face model download (not timed, done before the first run of a model).

Files:

- `bench.py`: the matrix runner (`--help` documents every flag).
- `make_synthetic.py`: a deterministic espeak-ng Polish fixture for speed regression and plumbing checks.
- `../bench-transcribe.ts`: runs the real product `transcribe` job on the same manifest (end to end, see the last section).
- Same VAD and chunking as `scripts/asr-spike/harness.py` (imported by path), so numbers compare with the earlier spike.

Python: use one with `faster-whisper`, `jiwer`, `numpy`, `soundfile`; `ffmpeg` on PATH. Optional: `num2words` (digits in a
reference are spelled out before WER, otherwise "12" never matches "dwanaście"). Set `ASR_PYTHON` to that interpreter (it runs the
workers) and set `HF_HOME` to a cache directory with room for the models.

## Structures

| `--structure` | what runs |
|---|---|
| `sequential` | a fresh process per track, tracks one after another, model loaded in each (the old product structure; `--chunks-per-call N` makes it a process per N chunks like the old helper per batch) |
| `parallel-tracks` | one process per track, run concurrently (at most `--max-parallel`), each with `--threads` and its own copy of the model |
| `persistent` | one process, model loaded once, all tracks one after another in it |
| `batched` | persistent, with `BatchedInferencePipeline` batching the chunks of a track (`--batch-size`) |
| `workers` (alias `threaded-workers`) | one process, one `WhisperModel(cpu_threads=T, num_workers=W)` (a single copy of the weights) and a pool of W threads decoding the chunk batches of all tracks concurrently; W = `--workers` (default 2), batch = `--chunks-per-call` chunks (default: each track in W parts). It keeps `W x threads` cores busy, so the node guard counts that |

## Putting real material in

Everything below lives in one directory **outside the repository**, for example `~/asr-data`, passed as `--data` (or `ASR_BENCH_DATA`).
Results are written into `<data>/results/` by default for the same reason: with `--keep-text` they contain the transcript.

What to record: 3 sessions of about 10 minutes of a normal two-person conversation, one track per speaker (what SyncRecord
records anyway), at the real distance and in a real room. Make one of the three with a quiet microphone (speaker far from the
mic or gain turned down; the energy VAD of the product is most fragile there). Any format ffmpeg reads is fine (wav, webm, m4a).

Reference per track, corrected by hand once:

1. Run any engine over the track (`bench.py ... --keep-text`, or the product's transcript) to get a draft.
2. Listen once and correct it into a plain text file `s1/anna.txt` (one sentence per line, spelling as you want it counted; digits are fine if `num2words` is installed).
3. Optional, for the word-onset gate: a word list `s1/anna.words.json` = `[{"w": "dzień", "s": 12.34, "e": 12.61}, ...]` (seconds on the track). A forced aligner gives this; if it is late by a fixed amount, pass `--ref-bias-ms`.
4. Optional: `spans` = `[[start, end], ...]` seconds of the sentences, for the missing-sentences check without word times. With a word list the spans are derived from it.

`manifest.json` (paths are relative to `--data`):

```json
{
  "name": "my-conversations",
  "sessions": [
    {
      "id": "s1",
      "lang": "pl",
      "tracks": [
        { "speaker": "Anna", "audio": "s1/anna.wav", "reference": "s1/anna.txt" },
        { "speaker": "Bartek", "audio": "s1/bartek.wav", "reference": "s1/bartek.words.json", "spans": "s1/bartek.spans.json" }
      ]
    }
  ]
}
```

`reference` is plain text (`.txt`, gives WER and CER) or a word list (`.json`, gives WER, CER, onset accuracy and missing
sentences). `reference` and `spans` are optional per track; a track without a reference is still timed. `lang` in the manifest
is informational: the language used is `--lang` (default `pl`).

## Commands

Speed regression on the synthetic fixture (no real data needed; about 5 minutes of audio per track):

```sh
export ASR_PYTHON=/path/to/venv/bin/python HF_HOME=/path/to/hf-cache
$ASR_PYTHON scripts/asr-bench/make_synthetic.py --out /tmp/synth --sentences 25
$ASR_PYTHON scripts/asr-bench/bench.py --data /tmp/synth --model base,small --threads 4 \
    --structure sequential,persistent,parallel-tracks,workers --workers 2 --repeat 3
# a quiet microphone on track B (VAD stress): make_synthetic.py --quiet-db 30
```

Full matrix on real material (the baseline of the gates is the turbo model, int8, sequential, 4 threads, so include it):

```sh
$ASR_PYTHON scripts/asr-bench/bench.py --data ~/asr-data --lang pl \
    --model deepdml/faster-whisper-large-v3-turbo-ct2,medium,small \
    --compute int8,int8_float32 --threads 2,4,8 \
    --structure sequential,parallel-tracks,persistent,batched,workers --batch-size 8 --workers 2 --repeat 3 \
    --rss-limit-mb 4000 --label vps
# the old helper started a process per group of chunks: --structure sequential --chunks-per-call 8
# list the expanded matrix first with --dry-run
```

Other engines, if they exist on the machine (otherwise they are listed under "Not run or failed", never an error):

```sh
WHISPER_CLI=/opt/whisper.cpp/build/bin/whisper-cli \
$ASR_PYTHON scripts/asr-bench/bench.py --data ~/asr-data --engine wcpp,sherpa \
    --model wcpp=/models/ggml-small.bin,sherpa=/models/parakeet-tdt-0.6b-v3-int8 --threads 4 --structure sequential,persistent
```

Mac run: the same script on the Mac, with a distinct label, then merge the JSON files into one table:

```sh
# on the Mac (python with faster-whisper; /proc is absent there, memory is read with ps and ru_maxrss)
python scripts/asr-bench/bench.py --data ~/asr-data --label mac-m2 --out mac.json ...same axes...
# anywhere, with both files copied next to each other
python scripts/asr-bench/bench.py --merge vps.json mac.json --out merged.json
```

`--merge` runs nothing: it concatenates the runs, keeps one machine header per file and prints one table with `machine / config` rows.
The WER gate compares each machine with its own baseline row.

## What is measured

Per run (one config on one session): wall of the whole run measured by the parent, and inside the workers the stages
process startup (interpreter and imports), model load, decode to PCM (ffmpeg), VAD plus chunking, and ASR (the decode of the
chunks). Stage columns in the table are worker-seconds summed over processes and tracks; they exceed wall when tracks run in parallel. For `workers` the ASR stage is the wall of the concurrent ASR phase.

- **RTF**: audio RTF = ASR stage over the summed track audio seconds (the spike's definition); wall RTF = whole run wall over the same audio (the honest "what the user waits"); speech RTF = ASR stage over speech seconds.
- **Cold vs warm**: `repeat` 0 is the cold run (first use of the model files by this process, page cache); the table shows its wall as "run 1 wall" next to the median over all repeats. Inside one process (persistent, batched) the RTF of the first track is shown against the later tracks.
- **Peak RSS**: every worker reports its own `VmHWM` (exact peak of that process); concurrent workers add up (parallel-tracks: the sum over the processes running at once, an upper bound as peaks need not coincide; `workers` is a single process, so its one `VmHWM` already covers both decoders). The parent also polls the whole process tree every 0.2 s (sum of the `VmHWM` of all live descendants, ffmpeg included) and the larger of the two is reported. `getrusage(RUSAGE_CHILDREN)` is not used: it returns the maximum of one child, not the sum of parallel ones.
- **loadavg**: `/proc/loadavg` (`os.getloadavg`) before and after every run. A run whose loadavg1 before it exceeded `nproc / 2` is flagged `noisy` and counted in the table; do not trust such numbers, rerun when the node is quiet.
- **Quality** (only with a reference): WER and CER (jiwer) on normalised text, pooled over all tracks; onset accuracy = share of reference words whose start is within 100 ms of the aligned hypothesis word (SequenceMatcher alignment, as `asr-spike/evaluate.py`); long gaps = hypothesis gaps over 4 s between consecutive words (and the track edges) that cover more than 0.3 s of a reference span, plus reference spans without a single hypothesis word.

## Gates

Evaluated per config in the summary, baseline = `--baseline` (default `fw:deepdml/faster-whisper-large-v3-turbo-ct2:int8:t4:sequential`, taken from the same machine):

| gate | rule | flag |
|---|---|---|
| WER | at most baseline + 1.0 point absolute | `--wer-margin` |
| onset | at least 70 % of reference words within 100 ms | `--onset-min`, `--onset-window-ms` |
| memory | peak RSS of the process tree under the limit | `--rss-limit-mb` (default 4000) |
| speed | 0.04 s per audio second (wall RTF by default) | `--rtf-target`, `--rtf-basis` |

A gate with no data (no reference, no word times, baseline not in the run) is `n/a` and the overall verdict is `INCOMPLETE`, never `PASS`.

## Shared node safety

- `--max-parallel` (default 2) caps concurrent worker processes. Configs whose processes x threads exceed the core count are skipped (listed in the output) unless `--oversubscribe`.
- A run is skipped when `MemAvailable` is below `--min-free-mb` (Linux).
- Workers are children of the bench process; Ctrl-C ends them with it. Model downloads go to `--hf-home` (default `$HF_HOME`, else under the temp dir), not to `~/.cache`.
- loadavg is recorded around every run and noisy runs are flagged, see above. The run order is config by config, repeat by repeat, so a noisy period shows up as outliers in the repeats of one config; the median over repeats absorbs one.

## Output

`<data>/results/bench-<label>-<time>.json` holds every raw run (per run: stage times, RTFs, RSS, loadavg, quality counts, per track
numbers) plus the machine header (cpu, cores, memory, loadavg, library versions); the markdown table is written next to it and printed.
`--keep-text` / `--keep-words` add the hypothesis to the JSON (private content: keep that file out of git).

## The product end to end

`scripts/bench-transcribe.ts` runs the real `transcribe` job (conform first) of the product on the same manifest and prints wall,
engine wall, conform seconds and peak child memory per run and the median:

```sh
ASR_PYTHON=$ASR_PYTHON npx tsx scripts/bench-transcribe.ts --manifest ~/asr-data/manifest.json --lang pl --repeat 3 --dir /tmp/bench-asr
```

Its peak child memory is the highest sum of `VmHWM` over the job's process group and descendants, so two python workers running at once are both counted.
Use `bench.py` to choose the engine settings and this script to confirm what the product really does.
