#!/usr/bin/env python3
"""ASR speed and quality matrix runner for real two-person conversation recordings (local only).

Benchmarks engines and models directly (not the product's job code), so the same script measures the old process structure
(a fresh process per track, model loaded every time) and the new ones (parallel tracks, a persistent process, batched decoding).
The VAD, chunking and word time mapping are the ones of scripts/asr-spike/harness.py, so numbers compare with the earlier spike.

Real recordings and reference transcripts live OUTSIDE git, in the directory given by --data (env ASR_BENCH_DATA).
Nothing here talks to a cloud or paid API; the only network use is the free model download of Hugging Face.
See scripts/asr-bench/README.md for the manifest format and recipes.

Examples:
  bench.py --data ~/asr-data --model base,small --structure sequential,persistent --threads 4 --repeat 3
  bench.py --merge mac.json vps.json --out merged.json
"""
import argparse
import bisect
import difflib
import importlib.metadata
import importlib.util
import itertools
from concurrent.futures import ThreadPoolExecutor
import json
import os
import platform
import re
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.dont_write_bytecode = True  # importing the spike harness must not leave a __pycache__ in the repo
HERE = Path(__file__).resolve().parent
HARNESS_PATH = HERE.parent / "asr-spike" / "harness.py"
SR = 16000
DEFAULT_BASELINE = "fw:deepdml/faster-whisper-large-v3-turbo-ct2:int8:t4:sequential"
STRUCTURES = ("sequential", "parallel-tracks", "persistent", "batched", "workers")
STRUCTURE_ALIASES = {"threaded-workers": "workers"}
RUN_COUNTER = itertools.count(1)
LOAD_NOISY_FRACTION = 0.5  # a run is flagged noisy when loadavg1 before it exceeded nproc * this


def load_harness():
    """Imports scripts/asr-spike/harness.py by path (the directory is not a package)."""
    spec = importlib.util.spec_from_file_location("asr_spike_harness", HARNESS_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------- text and quality metrics
def norm(text):
    return re.sub(r"\s+", " ", re.sub(r"[\W_]+", " ", text.lower())).strip()


try:  # optional: spell digits out so "12" in a reference matches "dwanascie" from the engine
    from num2words import num2words
except ImportError:
    num2words = None


def wer_text(lang, text):
    """Normalisation for WER and CER: lower case, no punctuation, digits spelled out when num2words is installed."""
    text = norm(text)
    if num2words is not None and lang in ("pl", "en"):
        text = norm(re.sub(r"\d+", lambda m: num2words(int(m.group()), lang=lang), text))
    return text


def error_counts(ref, hyp, characters=False):
    """(errors, reference length) with jiwer; an empty hypothesis is all deletions."""
    import jiwer

    unit_ref = len(ref) if characters else len(ref.split())
    if unit_ref == 0:
        return 0, 0
    if not hyp.strip():
        return unit_ref, unit_ref
    out = (jiwer.process_characters if characters else jiwer.process_words)(ref, hyp)
    return out.substitutions + out.deletions + out.insertions, unit_ref


def onset_accuracy(reference, hyp, window=0.1, bias=0.0):
    """Reference words whose start the engine got within `window` s, matched by sequence alignment (evaluate.py timing())."""
    ref_words = [(norm(w["w"]), w) for w in reference]
    ref_words = [(n, w) for n, w in ref_words if n]
    hyp_words = [(norm(w["w"]), w) for w in hyp]
    hyp_words = [(n, w) for n, w in hyp_words if n]
    matcher = difflib.SequenceMatcher(a=[n for n, _ in ref_words], b=[n for n, _ in hyp_words], autojunk=False)
    hits = matched = 0
    for block in matcher.get_matching_blocks():
        for k in range(block.size):
            matched += 1
            if abs(hyp_words[block.b + k][1]["s"] - (ref_words[block.a + k][1]["s"] - bias)) <= window:
                hits += 1
    return hits, matched, len(ref_words)


def spans_from_words(words, join_gap=1.0):
    spans = []
    for w in sorted(words, key=lambda x: x["s"]):
        if spans and w["s"] - spans[-1][1] < join_gap:
            spans[-1][1] = max(spans[-1][1], w["e"])
        else:
            spans.append([w["s"], w["e"]])
    return spans


def missing_check(hyp, spans, audio_sec, gap=4.0):
    """Gaps longer than `gap` s between consecutive hypothesis words (and track edges) that cover more than 0.3 s of a reference span,
    and reference spans that no hypothesis word overlaps at all."""
    hyp = sorted(hyp, key=lambda w: w["s"])
    gaps, prev_end = [], 0.0
    for w in hyp:
        if w["s"] - prev_end > gap:
            gaps.append((prev_end, w["s"]))
        prev_end = max(prev_end, w["e"])
    if audio_sec - prev_end > gap:
        gaps.append((prev_end, audio_sec))
    gap_hits = sum(1 for g0, g1 in gaps if any(min(e, g1) - max(s, g0) > 0.3 for s, e in spans))
    empty = sum(1 for s, e in spans if not any(w["e"] > s and w["s"] < e for w in hyp))
    return gap_hits, empty


# ---------------------------------------------------------------- process memory and machine info
IS_LINUX = Path("/proc/self/status").exists()


def self_peak_rss_mb():
    """Peak resident set of this process (VmHWM on Linux, ru_maxrss elsewhere)."""
    if IS_LINUX:
        match = re.search(r"VmHWM:\s+(\d+)", Path("/proc/self/status").read_text())
        if match:
            return int(match.group(1)) / 1024
    import resource

    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak / (1024 * 1024) if sys.platform == "darwin" else peak / 1024


def descendant_rss_mb(root_pid):
    """Sum over the live descendants of root_pid of their peak RSS in MB (Linux VmHWM; `ps` RSS elsewhere), and their count."""
    if IS_LINUX:
        parent, alive = {}, []
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            try:
                stat = Path(f"/proc/{entry}/stat").read_text()
                parent[int(entry)] = int(stat[stat.rindex(")") + 2 :].split()[1])
            except (OSError, ValueError):
                continue
        total, count = 0.0, 0
        for pid in parent:
            node, depth = pid, 0
            while node in parent and node != root_pid and depth < 64:
                node, depth = parent[node], depth + 1
            if node == root_pid and pid != root_pid:
                try:
                    match = re.search(r"VmHWM:\s+(\d+)", Path(f"/proc/{pid}/status").read_text())
                except OSError:
                    continue
                if match:
                    total += int(match.group(1)) / 1024
                    count += 1
        return total, count
    try:
        rows = subprocess.run(["ps", "-axo", "pid=,ppid=,rss="], capture_output=True, text=True, timeout=5).stdout.split("\n")
    except (OSError, subprocess.SubprocessError):
        return 0.0, 0
    table = {}
    for row in rows:
        parts = row.split()
        if len(parts) == 3:
            table[int(parts[0])] = (int(parts[1]), int(parts[2]) / 1024)
    total, count = 0.0, 0
    for pid, (_, rss) in table.items():
        node, depth = pid, 0
        while node in table and node != root_pid and depth < 64:
            node, depth = table[node][0], depth + 1
        if node == root_pid and pid != root_pid:
            total, count = total + rss, count + 1
    return total, count


class RssPoller(threading.Thread):
    """Samples the process tree below this process while a run is going; keeps the highest sum of the members' peak RSS."""

    def __init__(self, interval=0.2):
        super().__init__(daemon=True)
        self.interval, self.peak, self.max_procs, self._halt = interval, 0.0, 0, threading.Event()

    def run(self):
        while not self._halt.is_set():
            total, count = descendant_rss_mb(os.getpid())
            self.peak, self.max_procs = max(self.peak, total), max(self.max_procs, count)
            self._halt.wait(self.interval)

    def finish(self):
        self._halt.set()
        self.join()
        return self.peak, self.max_procs


def mem_available_mb():
    try:
        match = re.search(r"MemAvailable:\s+(\d+)", Path("/proc/meminfo").read_text())
        return int(match.group(1)) / 1024 if match else None
    except OSError:
        return None


def machine_info(python):
    info = {"host": socket.gethostname(), "platform": platform.platform(), "nproc": os.cpu_count(), "python_bench": sys.version.split()[0], "python_workers": python}
    cpu = None
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                cpu = line.split(":", 1)[1].strip()
                break
    except OSError:
        pass
    if cpu is None and sys.platform == "darwin":
        try:
            cpu = subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True, text=True).stdout.strip() or None
        except OSError:
            pass
    info["cpu"] = cpu or platform.processor() or "unknown"
    mem = None
    try:
        mem = int(re.search(r"MemTotal:\s+(\d+)", Path("/proc/meminfo").read_text()).group(1)) / 1024
    except (OSError, AttributeError):
        if sys.platform == "darwin":
            try:
                mem = int(subprocess.run(["sysctl", "-n", "hw.memsize"], capture_output=True, text=True).stdout.strip()) / 1024**2
            except (OSError, ValueError):
                pass
    info["memory_mb"] = round(mem) if mem else None
    info["loadavg_at_start"] = [round(x, 2) for x in os.getloadavg()]
    try:
        out = subprocess.run([python, str(Path(__file__).resolve()), "_info"], capture_output=True, text=True, timeout=120)
        info["libraries"] = json.loads(out.stdout.strip().splitlines()[-1])
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        info["libraries"] = {}
    return info


def library_versions():
    versions = {}
    for name in ("faster-whisper", "ctranslate2", "numpy", "soundfile", "jiwer", "num2words", "sherpa-onnx", "onnxruntime", "huggingface-hub"):
        try:
            versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            versions[name] = None
    return versions


# ---------------------------------------------------------------- worker side (runs in its own process)
def decode_pcm(path, limit_sec=0.0):
    """Any ffmpeg-readable file to 16 kHz mono float32."""
    import numpy as np

    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-ac", "1", "-ar", str(SR)]
    if limit_sec:
        cmd += ["-t", str(limit_sec)]
    out = subprocess.run(cmd + ["-f", "f32le", "-"], capture_output=True)
    if out.returncode != 0:
        raise RuntimeError(f"ffmpeg failed on {path}: {out.stderr.decode(errors='replace')[-300:]}")
    return np.frombuffer(out.stdout, dtype="float32")


def make_fw_engine(spec, lang):
    import numpy as np
    from faster_whisper import BatchedInferencePipeline, WhisperModel

    model = WhisperModel(spec["model"], device="cpu", compute_type=spec["compute"], cpu_threads=spec["threads"], num_workers=spec["workers"] if spec["structure"] == "workers" else 1)
    if spec["structure"] != "batched":

        def run(chunks):
            results = []
            for chunk in chunks:
                segments, _ = model.transcribe(chunk["audio"], language=lang, word_timestamps=True, vad_filter=False, beam_size=1, condition_on_previous_text=False, temperature=0.0)
                results.append([{"w": w.word.strip(), "s": w.start, "e": w.end} for seg in segments for w in seg.words if w.word.strip()])
            return results

        return run
    pipeline = BatchedInferencePipeline(model)
    gap = 0.5

    def run_batched(chunks):
        """All chunks of the track go to the pipeline as clips of one long waveform, so they are batched across chunks."""
        if not chunks:
            return []
        offsets, parts, clips, at = [], [], [], 0.0
        for chunk in chunks:
            length = len(chunk["audio"]) / SR
            offsets.append(at)
            clips.append({"start": at, "end": at + length})
            parts += [chunk["audio"], np.zeros(int(gap * SR), dtype="float32")]
            at += length + gap
        segments, _ = pipeline.transcribe(np.concatenate(parts), language=lang, word_timestamps=True, vad_filter=False, beam_size=1, condition_on_previous_text=False, temperature=0.0, clip_timestamps=clips, batch_size=spec["batch"])
        results = [[] for _ in chunks]
        for seg in segments:
            for w in seg.words or []:
                if not w.word.strip():
                    continue
                index = max(0, bisect.bisect_right(offsets, w.start + 1e-6) - 1)
                results[index].append({"w": w.word.strip(), "s": w.start - offsets[index], "e": w.end - offsets[index]})
        return results

    return run_batched


def make_engine(spec, harness):
    lang = None if spec["lang"] == "auto" else spec["lang"]
    if spec["engine"] == "fw":
        return make_fw_engine(spec, lang)
    if spec["engine"] == "wcpp":
        return harness.engine_wcpp(spec["model"], lang or "auto", spec["threads"])
    if spec["engine"] == "sherpa":
        return harness.engine_sherpa(spec["model"], lang, spec["threads"])
    raise RuntimeError(f"unknown engine {spec['engine']}")


def run_threaded(spec, harness, run, out):
    """The `workers` structure: one process, one model with num_workers=W, and a pool of W threads that decode the chunk batches of
    all tracks concurrently. Decode and VAD of every track come first, then one timed ASR phase."""
    prepared = []
    for index, job in enumerate(spec["tracks"]):
        t0 = time.time()
        audio = decode_pcm(job["path"], spec.get("limit_sec", 0.0))
        decode_sec = time.time() - t0
        t0 = time.time()
        segs, db = harness.energy_vad(audio)
        segs = harness.split_long(segs, db)
        chunks = harness.chunks_of(audio, segs)
        prepared.append({"job": job, "index": index, "audio_sec": len(audio) / SR, "speech_sec": sum(e - s for s, e in segs), "chunks": chunks, "decode_sec": decode_sec, "vad_sec": time.time() - t0, "words": [], "asr_sec": 0.0})
        del audio
    batches = []
    for track in prepared:
        total = len(track["chunks"])
        size = spec["chunks_per_call"] or max(1, -(-total // spec["workers"]))
        batches += [(track, track["chunks"][a : a + size]) for a in range(0, total, size)]

    def decode_batch(item):
        track, chunks = item
        t0 = time.time()
        per_chunk = run(chunks)
        return track, chunks, per_chunk, time.time() - t0

    t0 = time.time()
    with ThreadPoolExecutor(max_workers=spec["workers"]) as pool:
        finished = list(pool.map(decode_batch, batches))
    out["asr_phase_sec"] = time.time() - t0
    for track, chunks, per_chunk, seconds in finished:
        track["asr_sec"] += seconds
        for chunk, ws in zip(chunks, per_chunk):
            for w in ws:
                track["words"].append({"w": w["w"], "s": harness.to_track_time(chunk, w["s"]), "e": harness.to_track_time(chunk, w["e"])})
    for track in prepared:
        track["words"].sort(key=lambda w: w["s"])
        out["tracks"].append({
            "speaker": track["job"]["speaker"], "slice_index": 0, "index_in_process": track["index"], "audio_sec": track["audio_sec"], "speech_sec": track["speech_sec"],
            "chunks": len(track["chunks"]), "chunks_total": None, "decode_sec": track["decode_sec"], "vad_sec": track["vad_sec"], "asr_sec": track["asr_sec"], "words": track["words"],
        })


def worker_main(spec_path, out_path):
    entered = time.time()
    spec = json.loads(Path(spec_path).read_text(encoding="utf8"))
    out = {"startup_sec": entered - spec["spawn_ts"], "tracks": []}
    try:
        harness = load_harness()
        t0 = time.time()
        run = make_engine(spec, harness)
        out["load_sec"] = time.time() - t0
        if spec["structure"] == "workers":
            run_threaded(spec, harness, run, out)
        for index, job in enumerate([] if spec["structure"] == "workers" else spec["tracks"]):
            t0 = time.time()
            audio = decode_pcm(job["path"], spec.get("limit_sec", 0.0))
            decode_sec = time.time() - t0
            t0 = time.time()
            segs, db = harness.energy_vad(audio)
            segs = harness.split_long(segs, db)
            chunks = harness.chunks_of(audio, segs)
            vad_sec = time.time() - t0
            if job.get("slice"):
                chunks = chunks[job["slice"][0] : job["slice"][1]]
            t0 = time.time()
            per_chunk = run(chunks)
            asr_sec = time.time() - t0
            words = []
            for chunk, ws in zip(chunks, per_chunk):
                for w in ws:
                    words.append({"w": w["w"], "s": harness.to_track_time(chunk, w["s"]), "e": harness.to_track_time(chunk, w["e"])})
            words.sort(key=lambda w: w["s"])
            out["tracks"].append({
                "speaker": job["speaker"], "slice_index": job.get("slice_index", 0), "index_in_process": index,
                "audio_sec": len(audio) / SR, "speech_sec": sum(e - s for s, e in segs), "chunks": len(chunks), "chunks_total": job.get("chunks_total"),
                "decode_sec": decode_sec, "vad_sec": vad_sec, "asr_sec": asr_sec, "words": words,
            })
        out["chunk_counts"] = [t["chunks"] for t in out["tracks"]]
    except Exception as error:  # reported to the parent, which records the run as failed and goes on
        out["error"] = f"{type(error).__name__}: {error}"
    out["worker_wall_sec"] = time.time() - entered
    out["peak_rss_mb"] = self_peak_rss_mb()
    Path(out_path).write_text(json.dumps(out, ensure_ascii=False), encoding="utf8")
    return 0 if "error" not in out else 1


def prepare_main(engine, model):
    """Checks that an engine can run here and fetches the model, outside any timed run. Prints one JSON line."""
    reply = {"ok": True, "reason": None}
    try:
        if engine == "fw":
            import ctranslate2
            import faster_whisper
            from faster_whisper.utils import download_model

            supported = sorted(ctranslate2.get_supported_compute_types("cpu"))
            reply["supported_compute"] = supported
            if not Path(model).is_dir():
                download_model(model)
            reply["faster_whisper"] = faster_whisper.__version__
        elif engine == "wcpp":
            binary = os.environ.get("WHISPER_CLI", "whisper-cli")
            if shutil.which(binary) is None:
                raise RuntimeError(f"{binary} not found (set WHISPER_CLI or --whisper-cli)")
            if not Path(model).is_file():
                raise RuntimeError(f"model file {model} not found")
        elif engine == "sherpa":
            import sherpa_onnx  # noqa: F401

            if not (Path(model) / "tokens.txt").is_file():
                raise RuntimeError(f"model directory {model} has no tokens.txt")
            load_harness()
    except Exception as error:
        reply = {"ok": False, "reason": f"{type(error).__name__}: {error}"}
    print(json.dumps(reply))
    return 0


# ---------------------------------------------------------------- manifest
def read_reference(path):
    """A reference file: .txt is plain text, .json a word list [{w,s,e}] (or {"words": [...]})."""
    if path.suffix.lower() == ".json":
        data = json.loads(path.read_text(encoding="utf8"))
        words = data["words"] if isinstance(data, dict) else data
        words = [{"w": str(w["w"]), "s": float(w["s"]), "e": float(w["e"])} for w in words]
        return " ".join(w["w"] for w in words), words
    return path.read_text(encoding="utf8"), None


def read_spans(path):
    data = json.loads(path.read_text(encoding="utf8"))
    return [[float(x["s"]), float(x["e"])] if isinstance(x, dict) else [float(x[0]), float(x[1])] for x in data]


def load_manifest(manifest_path, data_dir, only, limit_sec=0.0):
    manifest = json.loads(manifest_path.read_text(encoding="utf8"))
    sessions = []
    for session in manifest["sessions"]:
        if only and session["id"] not in only:
            continue
        tracks = []
        for track in session["tracks"]:
            audio = (data_dir / track["audio"]).resolve()
            if not audio.is_file():
                raise SystemExit(f"manifest: audio file missing: {audio}")
            item = {"speaker": track["speaker"], "path": str(audio), "ref_text": None, "ref_words": None, "ref_spans": None}
            if track.get("reference"):
                item["ref_text"], item["ref_words"] = read_reference((data_dir / track["reference"]).resolve())
            if track.get("spans"):
                item["ref_spans"] = read_spans((data_dir / track["spans"]).resolve())
            elif item["ref_words"]:
                item["ref_spans"] = spans_from_words(item["ref_words"])
            if limit_sec:  # the tracks are cut: a word list and spans are cut with them, a plain text cannot be
                if item["ref_words"]:
                    item["ref_words"] = [w for w in item["ref_words"] if w["e"] <= limit_sec]
                    item["ref_text"] = " ".join(w["w"] for w in item["ref_words"])
                if item["ref_spans"]:
                    item["ref_spans"] = [sp for sp in item["ref_spans"] if sp[1] <= limit_sec]
                if item["ref_text"] is not None and not item["ref_words"]:
                    print(f"warning: --limit-sec cuts the audio of {track['speaker']} but its plain-text reference stays whole: WER and CER are not meaningful (use a word-list reference)", file=sys.stderr)
            tracks.append(item)
        sessions.append({"id": session["id"], "tracks": tracks})
    if not sessions:
        raise SystemExit("manifest: no sessions selected")
    return sessions


# ---------------------------------------------------------------- matrix
def split_list(text):
    return [x.strip() for x in text.split(",") if x.strip()]


def config_key(cfg):
    key = f"{cfg['engine']}:{cfg['model']}:{cfg['compute']}:t{cfg['threads']}:{cfg['structure']}"
    if cfg["structure"] == "batched":
        key += f":b{cfg['batch']}"
    if cfg["structure"] == "workers":
        key += f":w{cfg['workers']}"
    if cfg["structure"] in ("sequential", "workers") and cfg["chunks_per_call"]:
        key += f":c{cfg['chunks_per_call']}"
    return key


def expand_configs(args):
    models = {}
    for entry in split_list(args.model):
        engine, _, rest = entry.partition("=")
        if rest and engine in ("fw", "wcpp", "sherpa"):
            models.setdefault(engine, []).append(rest)
        else:
            models.setdefault("fw", []).append(entry)
    configs, unavailable = [], []
    for engine in split_list(args.engine):
        if engine not in ("fw", "wcpp", "sherpa"):
            raise SystemExit(f"unknown engine {engine} (fw, wcpp, sherpa)")
        if not models.get(engine):
            unavailable.append({"config": engine, "reason": f"no model for {engine}: pass --model {engine}=<path>"})
            continue
        for model in models[engine]:
            for compute in split_list(args.compute) if engine == "fw" else ["n/a"]:
                for threads in (int(x) for x in split_list(args.threads)):
                    for structure in split_list(args.structure):
                        structure = STRUCTURE_ALIASES.get(structure, structure)
                        if structure not in STRUCTURES:
                            raise SystemExit(f"unknown structure {structure} ({', '.join(STRUCTURES)})")
                        if structure in ("batched", "workers") and engine != "fw":
                            note = {"config": f"{engine}:{model}:{structure}", "reason": f"the {structure} structure exists only for engine fw"}
                            if note not in unavailable:
                                unavailable.append(note)
                            continue
                        for batch in [int(x) for x in split_list(args.batch_size)] if structure == "batched" else [None]:
                            cfg = {"engine": engine, "model": model, "compute": compute, "threads": threads, "structure": structure, "batch": batch, "chunks_per_call": args.chunks_per_call if structure in ("sequential", "workers") else 0, "workers": args.workers if structure == "workers" else 0}
                            cfg["key"] = config_key(cfg)
                            if all(c["key"] != cfg["key"] for c in configs):
                                configs.append(cfg)
    return configs, unavailable


def processes_of(cfg, sessions, max_parallel):
    return min(max(len(s["tracks"]) for s in sessions), max_parallel) if cfg["structure"] == "parallel-tracks" else 1


def cores_needed(cfg, sessions, max_parallel):
    """Cores the config keeps busy: one decoder per process (parallel-tracks) or per model worker (workers), each with `threads`."""
    decoders = cfg["workers"] if cfg["structure"] == "workers" else processes_of(cfg, sessions, max_parallel)
    return decoders * cfg["threads"]


def run_waves(waves, args, tmp, label):
    """Runs lists of worker specs: the specs of a wave run concurrently, waves one after another. Returns the worker results."""
    results = []
    env = dict(os.environ, HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false", HF_HOME=args.hf_home)
    if args.whisper_cli:
        env["WHISPER_CLI"] = args.whisper_cli
    counter = 0
    for wave in waves:
        procs = []
        for spec in wave:
            counter += 1
            spec_path, out_path, log_path = (Path(tmp) / f"{label}-{counter}.{ext}" for ext in ("spec.json", "out.json", "log"))
            spec = dict(spec, spawn_ts=time.time())
            spec_path.write_text(json.dumps(spec), encoding="utf8")
            log = open(log_path, "wb")
            proc = subprocess.Popen([args.python, str(Path(__file__).resolve()), "_worker", str(spec_path), str(out_path)], env=env, stdout=log, stderr=log)
            procs.append((proc, out_path, log_path, log))
        for proc, out_path, log_path, log in procs:
            code = proc.wait()
            log.close()
            if out_path.exists():
                results.append(json.loads(out_path.read_text(encoding="utf8")))
            else:
                tail = log_path.read_text(errors="replace")[-400:]
                results.append({"error": f"worker exited {code} without a result: {tail}", "tracks": [], "peak_rss_mb": 0.0, "startup_sec": 0.0, "load_sec": 0.0})
    return results


def plan_waves(cfg, session, args, chunk_counts):
    base = {"engine": cfg["engine"], "model": cfg["model"], "compute": cfg["compute"], "threads": cfg["threads"], "structure": cfg["structure"], "batch": cfg["batch"], "workers": cfg["workers"], "chunks_per_call": cfg["chunks_per_call"], "lang": args.lang, "limit_sec": args.limit_sec}
    tracks = session["tracks"]
    if cfg["structure"] in ("persistent", "batched", "workers"):
        return [[dict(base, tracks=[{"path": t["path"], "speaker": t["speaker"]} for t in tracks])]]
    if cfg["structure"] == "parallel-tracks":
        specs = [dict(base, tracks=[{"path": t["path"], "speaker": t["speaker"]}]) for t in tracks]
        size = max(1, args.max_parallel)
        return [specs[i : i + size] for i in range(0, len(specs), size)]
    waves = []  # sequential: one process per track, or per group of chunks when --chunks-per-call is set
    for t in tracks:
        total = chunk_counts.get(t["path"], 0)
        step = cfg["chunks_per_call"]
        if step and total:
            for n, a in enumerate(range(0, total, step)):
                waves.append([dict(base, tracks=[{"path": t["path"], "speaker": t["speaker"], "slice": [a, a + step], "slice_index": n, "chunks_total": total}])])
        else:
            waves.append([dict(base, tracks=[{"path": t["path"], "speaker": t["speaker"]}])])
    return waves


def score_track(track, words, audio_sec, args):
    quality = {"words": len(words)}
    if track["ref_text"] is not None:
        ref = wer_text(args.lang, track["ref_text"])
        hyp = wer_text(args.lang, " ".join(w["w"] for w in words))
        quality["wer_errors"], quality["ref_words"] = error_counts(ref, hyp)
        quality["cer_errors"], quality["ref_chars"] = error_counts(ref, hyp, characters=True)
    if track["ref_words"]:
        hits, matched, total = onset_accuracy(track["ref_words"], words, args.onset_window_ms / 1000, args.ref_bias_ms / 1000)
        quality["onset_hits"], quality["onset_total"] = hits, total
    if track["ref_spans"]:
        quality["missing_gaps"], quality["empty_spans"] = missing_check(words, track["ref_spans"], audio_sec)
        quality["ref_spans"] = len(track["ref_spans"])
    return quality


def run_once(cfg, session, repeat, args, tmp, chunk_counts):
    nproc = os.cpu_count() or 1
    load_before = os.getloadavg()
    waves = plan_waves(cfg, session, args, chunk_counts)
    poller = RssPoller()
    poller.start()
    t0 = time.time()
    workers = run_waves(waves, args, tmp, f"r{next(RUN_COUNTER)}")
    wall = time.time() - t0
    poll_peak, poll_procs = poller.finish()
    load_after = os.getloadavg()
    run = {"config": cfg["key"], **{k: cfg[k] for k in ("engine", "model", "compute", "threads", "structure", "batch", "chunks_per_call", "workers")}, "session": session["id"], "repeat": repeat, "cold": repeat == 0, "lang": args.lang,
           "wall_sec": wall, "load1_before": load_before[0], "load1_after": load_after[0], "load5_after": load_after[1], "noisy": load_before[0] > nproc * LOAD_NOISY_FRACTION, "nproc": nproc}
    errors = [w["error"] for w in workers if w.get("error")]
    if errors:
        run.update({"status": "failed", "error": errors[0]})
        return run
    run["status"] = "ok"
    run["startup_sec"] = sum(w["startup_sec"] for w in workers)
    run["load_sec"] = sum(w["load_sec"] for w in workers)
    track_results = [t for w in workers for t in w["tracks"]]
    # decode and VAD of a later slice of the same track repeat work the product does once: counted apart
    run["decode_sec"] = sum(t["decode_sec"] for t in track_results if t["slice_index"] == 0)
    run["vad_sec"] = sum(t["vad_sec"] for t in track_results if t["slice_index"] == 0)
    run["redundant_prep_sec"] = sum(t["decode_sec"] + t["vad_sec"] for t in track_results if t["slice_index"] > 0)
    # workers structure: the ASR phase is concurrent, its wall is the stage; the per-track asr_sec stay worker-seconds
    run["asr_sec"] = sum(w["asr_phase_sec"] if "asr_phase_sec" in w else sum(t["asr_sec"] for t in w["tracks"]) for w in workers)
    run["processes"] = len(workers)
    # peak RSS: workers report their own VmHWM exactly; concurrent ones add up. The poller is the cross-check (it also sees ffmpeg).
    concurrent = processes_of(cfg, [session], args.max_parallel)
    own = sorted((w["peak_rss_mb"] for w in workers), reverse=True)
    run["rss_workers_mb"] = sum(own[:concurrent])
    run["rss_poll_mb"] = poll_peak
    run["peak_rss_mb"] = max(run["rss_workers_mb"], poll_peak)
    run["peak_procs"] = poll_procs
    per_track = {}
    for t in track_results:
        slot = per_track.setdefault(t["speaker"], {"speaker": t["speaker"], "audio_sec": t["audio_sec"], "speech_sec": t["speech_sec"], "chunks": 0, "asr_sec": 0.0, "words": []})
        slot["chunks"] += t["chunks"]
        slot["asr_sec"] += t["asr_sec"]
        slot["words"] += t["words"]
        if t["slice_index"] == 0:
            slot["index_in_process"] = t["index_in_process"]
    run["audio_sec"] = sum(t["audio_sec"] for t in per_track.values())
    run["speech_sec"] = sum(t["speech_sec"] for t in per_track.values())
    run["chunks"] = sum(t["chunks"] for t in per_track.values())
    quality = {"words": 0, "wer_errors": 0, "ref_words": 0, "cer_errors": 0, "ref_chars": 0, "onset_hits": 0, "onset_total": 0, "missing_gaps": 0, "empty_spans": 0, "ref_spans": 0}
    seen = set()
    out_tracks = []
    for track in session["tracks"]:
        slot = per_track[track["speaker"]]
        slot["words"].sort(key=lambda w: w["s"])
        q = score_track(track, slot["words"], slot["audio_sec"], args)
        for k, v in q.items():
            quality[k] += v
            seen.add(k)
        entry = {k: slot[k] for k in ("speaker", "audio_sec", "speech_sec", "chunks", "asr_sec")} | {"index_in_process": slot.get("index_in_process", 0), "quality": q}
        if args.keep_text:
            entry["hyp_text"] = " ".join(w["w"] for w in slot["words"])
        if args.keep_words:
            entry["words"] = slot["words"]
        out_tracks.append(entry)
    run["words"] = quality["words"]
    run["quality"] = {k: quality[k] for k in quality if k in seen or k == "words"}
    run["tracks"] = out_tracks
    return run


def run_matrix(args):
    data = Path(args.data).expanduser().resolve()
    manifest = Path(args.manifest).expanduser() if args.manifest else data / "manifest.json"
    sessions = load_manifest(manifest, data, split_list(args.sessions) if args.sessions else [], args.limit_sec)
    configs, unavailable = expand_configs(args)
    nproc = os.cpu_count() or 1
    runnable = []
    for cfg in configs:
        needed = cores_needed(cfg, sessions, args.max_parallel)
        if not args.oversubscribe and needed > nproc:
            unavailable.append({"config": cfg["key"], "reason": f"skipped: {needed // cfg['threads']} decoder(s) x {cfg['threads']} threads exceed {nproc} cores (use --oversubscribe on a node you own)"})
            continue
        runnable.append(cfg)
    if args.dry_run:
        print(f"{len(sessions)} session(s), {sum(len(s['tracks']) for s in sessions)} track(s); {len(runnable)} config(s) x {args.repeat} repeat(s):")
        for cfg in runnable:
            print(" ", cfg["key"])
        for item in unavailable:
            print("  unavailable:", item["config"], "-", item["reason"])
        return 0
    stamp = time.strftime("%Y%m%d-%H%M%S")
    out = Path(args.out).expanduser() if args.out else data / "results" / f"bench-{args.label}-{stamp}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    machine = machine_info(args.python)
    machine["label"] = args.label
    machine["libraries_bench"] = library_versions()
    print(f"machine: {machine['cpu']} ({machine['nproc']} cores, {machine['memory_mb']} MB), loadavg {machine['loadavg_at_start']}", file=sys.stderr)

    prepared = {}
    for cfg in list(runnable):
        pkey = (cfg["engine"], cfg["model"])
        if pkey not in prepared:
            print(f"preparing {cfg['engine']} {cfg['model']} (model download is not timed) ...", file=sys.stderr)
            env = dict(os.environ, HF_HOME=args.hf_home, HF_HUB_DISABLE_TELEMETRY="1")
            if args.whisper_cli:
                env["WHISPER_CLI"] = args.whisper_cli
            res = subprocess.run([args.python, str(Path(__file__).resolve()), "_prepare", cfg["engine"], cfg["model"]], capture_output=True, text=True, env=env)
            try:
                prepared[pkey] = json.loads(res.stdout.strip().splitlines()[-1])
            except (ValueError, IndexError):
                prepared[pkey] = {"ok": False, "reason": f"prepare failed: {res.stderr[-300:]}"}
        info = prepared[pkey]
        reason = None if info["ok"] else info["reason"]
        if info["ok"] and cfg["engine"] == "fw" and cfg["compute"] not in info.get("supported_compute", [cfg["compute"]]):
            reason = f"compute type {cfg['compute']} not supported here (supported: {', '.join(info['supported_compute'])})"
        if reason:
            unavailable.append({"config": cfg["key"], "reason": f"unavailable: {reason}"})
            runnable.remove(cfg)

    runs = []
    chunk_counts = {}
    with tempfile.TemporaryDirectory(prefix="asr-bench-") as tmp:
        if any(c["structure"] == "sequential" and c["chunks_per_call"] for c in runnable):
            print("counting chunks per track for --chunks-per-call ...", file=sys.stderr)
            harness = load_harness()
            for s in sessions:
                for t in s["tracks"]:
                    audio = decode_pcm(t["path"], args.limit_sec)
                    segs, db = harness.energy_vad(audio)
                    chunk_counts[t["path"]] = len(harness.chunks_of(audio, harness.split_long(segs, db)))
        for cfg in runnable:
            for repeat in range(args.repeat):
                for session in sessions:
                    free = mem_available_mb()
                    if free is not None and free < args.min_free_mb:
                        runs.append({"config": cfg["key"], **{k: cfg[k] for k in ("engine", "model", "compute", "threads", "structure", "batch", "chunks_per_call", "workers")}, "session": session["id"], "repeat": repeat, "status": "skipped", "error": f"only {free:.0f} MB available, below --min-free-mb {args.min_free_mb}"})
                        continue
                    run = run_once(cfg, session, repeat, args, tmp, chunk_counts)
                    runs.append(run)
                    note = f"{run['status']}" + (f": {run['error'][:120]}" if run["status"] == "failed" else f" wall {run['wall_sec']:.1f}s rss {run['peak_rss_mb']:.0f}MB words {run['words']}" + (" NOISY" if run["noisy"] else ""))
                    print(f"[{cfg['key']}] session {session['id']} repeat {repeat + 1}/{args.repeat}: {note}", file=sys.stderr)
                if args.cooldown:
                    time.sleep(args.cooldown)
    machine["loadavg_at_end"] = [round(x, 2) for x in os.getloadavg()]
    result = {"schema": 1, "created": stamp, "machines": [machine], "settings": settings_of(args), "sessions": [{"id": s["id"], "tracks": [{"speaker": t["speaker"], "has_reference": t["ref_text"] is not None, "has_onsets": bool(t["ref_words"])} for t in s["tracks"]]} for s in sessions], "unavailable": unavailable, "runs": [dict(r, machine=args.label) for r in runs]}
    return finish(result, out, args)


def settings_of(args):
    return {k: getattr(args, k) for k in ("lang", "repeat", "baseline", "rss_limit_mb", "rtf_target", "rtf_basis", "wer_margin", "onset_min", "onset_window_ms", "max_parallel", "limit_sec", "chunks_per_call", "workers")}


def finish(result, out, args):
    table = summarize(result, args)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf8")
    md = out.with_suffix(".md")
    md.write_text(table, encoding="utf8")
    print(table)
    print(f"results: {out}\ntable:   {md}", file=sys.stderr)
    return 0


def merge_main(args):
    merged = None
    for name in args.merge:
        data = json.loads(Path(name).read_text(encoding="utf8"))
        if merged is None:
            merged = {"schema": data.get("schema", 1), "created": time.strftime("%Y%m%d-%H%M%S"), "machines": [], "settings": data.get("settings", {}), "sessions": data.get("sessions", []), "unavailable": [], "runs": []}
        labels = {m["label"] for m in merged["machines"]}
        for machine in data["machines"]:
            if machine["label"] in labels:
                raise SystemExit(f"{name}: machine label {machine['label']} appears twice; rerun with a distinct --label")
            merged["machines"].append(machine)
        merged["unavailable"] += [dict(u, machine=data["machines"][0]["label"]) if "machine" not in u else u for u in data.get("unavailable", [])]
        merged["runs"] += data["runs"]
    if merged is None:
        raise SystemExit("--merge needs at least one results file")
    if not args.out:
        raise SystemExit("--merge needs --out <merged.json>")
    return finish(merged, Path(args.out).expanduser(), args)


# ---------------------------------------------------------------- summary
def median(values):
    values = [v for v in values if v is not None]
    return statistics.median(values) if values else None


def aggregate(runs):
    """One row from the ok runs of one config: sums over sessions per repeat, then the median over repeats."""
    ok = [r for r in runs if r["status"] == "ok"]
    if not ok:
        return None
    by_repeat = {}
    for r in ok:
        by_repeat.setdefault(r["repeat"], []).append(r)
    sessions = {r["session"] for r in ok}
    complete = [rs for rs in by_repeat.values() if {r["session"] for r in rs} == sessions]
    rows = []
    for rs in complete:
        audio, speech = sum(r["audio_sec"] for r in rs), sum(r["speech_sec"] for r in rs)
        asr = sum(r["asr_sec"] for r in rs)
        wall = sum(r["wall_sec"] for r in rs)
        q = {k: sum(r["quality"].get(k, 0) for r in rs) for k in ("wer_errors", "ref_words", "cer_errors", "ref_chars", "onset_hits", "onset_total", "missing_gaps", "empty_spans", "ref_spans")}
        row = {"repeat": rs[0]["repeat"], "wall": wall, "startup": sum(r["startup_sec"] for r in rs), "load": sum(r["load_sec"] for r in rs), "decode": sum(r["decode_sec"] for r in rs), "vad": sum(r["vad_sec"] for r in rs), "asr": asr,
               "rtf_audio": asr / audio, "rtf_speech": asr / max(1e-6, speech), "rtf_wall": wall / audio, "rss": max(r["peak_rss_mb"] for r in rs), "load1": max(r["load1_before"] for r in rs), "noisy": any(r["noisy"] for r in rs),
               "wer": 100 * q["wer_errors"] / q["ref_words"] if q["ref_words"] else None, "cer": 100 * q["cer_errors"] / q["ref_chars"] if q["ref_chars"] else None,
               "onset": 100 * q["onset_hits"] / q["onset_total"] if q["onset_total"] else None, "missing": q["missing_gaps"] if q["ref_spans"] else None, "empty": q["empty_spans"] if q["ref_spans"] else None, "words": sum(r["words"] for r in rs)}
        rows.append(row)
    if not rows:
        return None
    first = sorted(rows, key=lambda r: r["repeat"])[0]
    agg = {k: median([r[k] for r in rows]) for k in rows[0] if k not in ("repeat", "noisy")}
    agg["runs"] = len(rows)
    agg["run1_wall"] = first["wall"] if first["repeat"] == 0 else None
    agg["noisy_runs"] = sum(1 for r in ok if r["noisy"])
    agg["ok_runs"] = len(ok)
    firsts = [t["asr_sec"] / t["audio_sec"] for r in ok if r["structure"] in ("persistent", "batched") for t in r["tracks"] if t["index_in_process"] == 0]
    laters = [t["asr_sec"] / t["audio_sec"] for r in ok if r["structure"] in ("persistent", "batched") for t in r["tracks"] if t["index_in_process"] > 0]
    agg["rtf_first"], agg["rtf_later"] = (median(firsts), median(laters)) if firsts and laters else (None, None)
    return agg


def find_baseline(rows, pattern):
    if pattern in ("", "none"):
        return None
    if pattern in rows:
        return pattern
    hits = [k for k in rows if pattern in k]
    return hits[0] if len(hits) == 1 else None


def gates(row, base, args):
    g = {}
    if row["wer"] is None or base is None or base["wer"] is None:
        g["wer"] = None
    else:
        g["wer"] = row["wer"] <= base["wer"] + args.wer_margin
    g["onset"] = None if row["onset"] is None else row["onset"] >= args.onset_min
    g["rss"] = row["rss"] <= args.rss_limit_mb
    rtf = row["rtf_wall"] if args.rtf_basis == "wall" else row["rtf_audio"]
    g["rtf"] = rtf <= args.rtf_target
    values = list(g.values())
    g["overall"] = "FAIL" if False in values else ("PASS" if None not in values else "INCOMPLETE")
    return g


def fmt(value, digits=1, suffix=""):
    return "-" if value is None else f"{value:.{digits}f}{suffix}"


def mark(value):
    return "n/a" if value is None else ("ok" if value else "FAIL")


def summarize(result, args):
    runs = result["runs"]
    machines = result["machines"]
    multi = len(machines) > 1
    lines = ["# ASR bench results", ""]
    for m in machines:
        libs = {k: v for k, v in (m.get("libraries") or {}).items() if v}
        lines.append(f"- **{m['label']}**: {m['cpu']}, {m['nproc']} cores, {m.get('memory_mb')} MB RAM, {m['platform']}; loadavg at start {m['loadavg_at_start']}, at end {m.get('loadavg_at_end', 'n/a')}; python {m.get('python_workers')}; libraries {', '.join(f'{k} {v}' for k, v in libs.items()) or 'n/a'}")
    sess = result["sessions"]
    lines += ["", f"Sessions: {', '.join(s['id'] for s in sess)} ({sum(len(s['tracks']) for s in sess)} tracks; references: {sum(t['has_reference'] for s in sess for t in s['tracks'])}, word onsets: {sum(t['has_onsets'] for s in sess for t in s['tracks'])}). Median over repeats; stage columns are worker-seconds summed over processes and tracks (they exceed wall when tracks run in parallel).", ""]
    table, rows = {}, {}
    for r in runs:
        table.setdefault((r["machine"], r["config"]), []).append(r)
    for key, rs in table.items():
        rows[key] = aggregate(rs)
    baselines = {}
    for m in machines:
        mine = {k[1]: v for k, v in rows.items() if k[0] == m["label"] and v}
        found = find_baseline(mine, args.baseline)
        baselines[m["label"]] = (found, mine.get(found) if found else None)
    label = (lambda k: f"{k[0]} / {k[1]}") if multi else (lambda k: k[1])

    lines += ["## Speed and memory", "", "| config | wall s | run 1 wall s | startup s | load s | decode s | VAD s | ASR s | RTF audio | RTF wall | RTF speech | RTF 1st/later track | peak RSS MB | loadavg1 before | noisy |", "|" + "---|" * 15]
    for key, row in rows.items():
        if row is None:
            continue
        pair = f"{row['rtf_first']:.3f}/{row['rtf_later']:.3f}" if row["rtf_first"] is not None else "-"
        lines.append(f"| {label(key)} | {fmt(row['wall'])} | {fmt(row['run1_wall'])} | {fmt(row['startup'])} | {fmt(row['load'])} | {fmt(row['decode'])} | {fmt(row['vad'])} | {fmt(row['asr'])} | {row['rtf_audio']:.4f} | {row['rtf_wall']:.4f} | {row['rtf_speech']:.4f} | {pair} | {row['rss']:.0f} | {row['load1']:.1f} | {row['noisy_runs']}/{row['ok_runs']} |")
    lines += ["", "RTF = seconds of work per second of audio. RTF audio: ASR stage only over the summed track audio (as in the earlier spike); RTF wall: whole run wall (process start, decode, VAD, model load, ASR) over the summed track audio; RTF speech: ASR stage over speech seconds only. `noisy` counts runs whose loadavg1 before the run exceeded nproc/2: such numbers are not clean.", ""]

    lines += ["## Quality", "", "| config | WER % | CER % | onset <=100 ms % | long gaps (>4 s) | empty ref spans | words |", "|---|---|---|---|---|---|---|"]
    for key, row in rows.items():
        if row is None:
            continue
        lines.append(f"| {label(key)} | {fmt(row['wer'], 2)} | {fmt(row['cer'], 2)} | {fmt(row['onset'])} | {fmt(row['missing'], 0)} | {fmt(row['empty'], 0)} | {row['words']:.0f} |")
    lines += ["", f"WER and CER on normalised text (lower case, no punctuation{', digits spelled out' if num2words else ''}), pooled over all tracks. Onset: share of reference words whose start is within the window of the aligned hypothesis word (needs a word-time reference). Long gaps: hypothesis gaps over 4 s that cover more than 0.3 s of a reference span; empty ref spans: reference spans without any hypothesis word.", ""]

    lines += ["## Gates", ""]
    for m in machines:
        name, base = baselines[m["label"]]
        lines.append(f"- {m['label']}: baseline = {name or 'not in this run (WER gate n/a)'}")
    lines += ["", f"WER <= baseline + {args.wer_margin} pt; onset >= {args.onset_min} %; peak RSS <= {args.rss_limit_mb} MB; RTF ({args.rtf_basis}) <= {args.rtf_target}.", "", "| config | WER | onset | RSS | RTF | overall |", "|---|---|---|---|---|---|"]
    for key, row in rows.items():
        if row is None:
            continue
        g = gates(row, baselines[key[0]][1], args)
        lines.append(f"| {label(key)} | {mark(g['wer'])} | {mark(g['onset'])} | {mark(g['rss'])} | {mark(g['rtf'])} | {g['overall']} |")
    failures = [r for r in runs if r["status"] != "ok"]
    if failures or result.get("unavailable"):
        lines += ["", "## Not run or failed", ""]
        for r in failures:
            lines.append(f"- {r.get('machine', '')} {r['config']} session {r['session']} repeat {r['repeat'] + 1}: {r['status']}: {r.get('error', '')[:300]}")
        for u in result.get("unavailable", []):
            lines.append(f"- {u.get('machine', '')} {u['config']}: {u['reason']}".replace("-  ", "- "))
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- self test and entry point
def self_test():
    ref = [{"w": "Ala", "s": 0.0, "e": 0.3}, {"w": "ma", "s": 0.4, "e": 0.5}, {"w": "kota", "s": 0.6, "e": 1.0}, {"w": "i", "s": 9.0, "e": 9.1}, {"w": "psa", "s": 9.2, "e": 9.6}]
    hyp = [{"w": "ala", "s": 0.05, "e": 0.3}, {"w": "ma", "s": 0.7, "e": 0.8}, {"w": "kota", "s": 0.62, "e": 1.0}]
    hits, matched, total = onset_accuracy(ref, hyp)
    assert (hits, matched, total) == (2, 3, 5), (hits, matched, total)
    spans = spans_from_words(ref)
    assert spans == [[0.0, 1.0], [9.0, 9.6]], spans
    assert missing_check(hyp, spans, 12.0) == (1, 1), missing_check(hyp, spans, 12.0)
    assert missing_check(hyp, [[0.0, 1.0]], 3.0) == (0, 0)
    assert missing_check([{"w": "a", "s": 0.0, "e": 1.0}, {"w": "b", "s": 9.0, "e": 9.6}], [[0.0, 1.0], [9.0, 9.6]], 10.0) == (0, 0)
    assert error_counts("ala ma kota", "ala ma psa") == (1, 3)
    assert error_counts("ala ma kota", "") == (3, 3)
    assert wer_text("pl", "Ala, ma kota!") == "ala ma kota"
    print("self-test ok")
    return 0


def build_parser():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = p.add_argument_group("input")
    g.add_argument("--data", default=os.environ.get("ASR_BENCH_DATA"), help="directory with the recordings, references and manifest.json (env ASR_BENCH_DATA); keep it outside git")
    g.add_argument("--manifest", help="manifest path (default <data>/manifest.json); relative file paths inside it are resolved against --data")
    g.add_argument("--sessions", default="", help="comma list of session ids to run (default all)")
    g.add_argument("--limit-sec", type=float, default=0.0, help="cut every track to this many seconds (quick tests)")
    g.add_argument("--lang", default="pl", choices=["pl", "en", "auto"], help="language passed to the engine and to the number normaliser (default pl)")
    a = p.add_argument_group("matrix axes (comma lists; the matrix is their product)")
    a.add_argument("--engine", default="fw", help="fw (faster-whisper), wcpp (whisper.cpp via WHISPER_CLI), sherpa (sherpa-onnx Parakeet transducer); an engine that cannot run here is reported unavailable, not an error")
    a.add_argument("--model", default="base", help="fw model names or paths (base, small, medium, deepdml/faster-whisper-large-v3-turbo-ct2); other engines as engine=path, e.g. wcpp=/m/ggml-small.bin sherpa=/m/parakeet")
    a.add_argument("--compute", default="int8", help="compute types for fw: int8, int8_float32, float32 (default int8)")
    a.add_argument("--threads", default="4", help="threads per process (default 4)")
    a.add_argument("--structure", default="sequential", help="sequential: a fresh process per track, tracks one after another (the old product structure, model loaded per process); parallel-tracks: one process per track, run concurrently, each with --threads; persistent: one process loads the model once and does all tracks; batched: persistent plus BatchedInferencePipeline across the chunks of a track; workers (alias threaded-workers): ONE process, one model with num_workers=--workers (shared weights) and a thread pool of that size decoding the chunk batches of all tracks concurrently (batch = --chunks-per-call chunks, default a track split into --workers parts)")
    a.add_argument("--workers", type=int, default=2, help="workers structure: model num_workers and size of the thread pool (default 2)")
    a.add_argument("--batch-size", default="8", help="batch sizes of the batched structure (default 8)")
    a.add_argument("--chunks-per-call", type=int, default=0, help="sequential: start a new process (model load included) per group of this many chunks, like the old helper per batch; 0 = one process per track. workers: chunks per batch handed to a thread")
    a.add_argument("--repeat", type=int, default=3, help="runs per config and session; the first one is the cold start (default 3, medians reported)")
    q = p.add_argument_group("gates")
    q.add_argument("--baseline", default=DEFAULT_BASELINE, help="config key the WER gate compares with, exact or a unique substring; 'none' disables (default turbo int8 sequential 4 threads)")
    q.add_argument("--wer-margin", type=float, default=1.0, help="allowed WER above the baseline in points (default 1.0)")
    q.add_argument("--onset-min", type=float, default=70.0, help="minimum share of reference words with onset within the window, percent (default 70)")
    q.add_argument("--onset-window-ms", type=float, default=100.0, help="onset window in ms (default 100)")
    q.add_argument("--ref-bias-ms", type=float, default=0.0, help="constant lateness of the reference word starts to subtract (a forced aligner is typically late by tens of ms)")
    q.add_argument("--rss-limit-mb", type=float, default=4000.0, help="peak RSS limit of the process tree in MB (default 4000)")
    q.add_argument("--rtf-target", type=float, default=0.04, help="target seconds per audio second (default 0.04)")
    q.add_argument("--rtf-basis", default="wall", choices=["wall", "asr"], help="RTF the gate uses: whole-run wall or ASR stage only (default wall)")
    s = p.add_argument_group("shared node safety")
    s.add_argument("--max-parallel", type=int, default=2, help="most worker processes running at once (default 2)")
    s.add_argument("--oversubscribe", action="store_true", help="allow processes x threads above the core count (off by default: such runs are skipped)")
    s.add_argument("--min-free-mb", type=float, default=2000.0, help="skip a run when MemAvailable is below this (Linux, default 2000)")
    s.add_argument("--cooldown", type=float, default=0.0, help="seconds to sleep between configs")
    o = p.add_argument_group("output and environment")
    o.add_argument("--out", help="results JSON path (default <data>/results/bench-<label>-<time>.json); the markdown table is written next to it")
    o.add_argument("--label", default=socket.gethostname(), help="machine label stored with the runs, needed distinct for --merge (default hostname)")
    o.add_argument("--keep-text", action="store_true", help="store the hypothesis text per track in the results (private content: keep the file out of git)")
    o.add_argument("--keep-words", action="store_true", help="store hypothesis words with times per track (large)")
    o.add_argument("--python", default=os.environ.get("ASR_PYTHON", sys.executable), help="Python of the workers, with faster-whisper (env ASR_PYTHON, default this interpreter)")
    o.add_argument("--hf-home", default=os.environ.get("HF_HOME") or str(Path(tempfile.gettempdir()) / "asr-bench-hf"), help="Hugging Face cache for model downloads (env HF_HOME, default under the temp dir)")
    o.add_argument("--whisper-cli", help="whisper.cpp whisper-cli binary (env WHISPER_CLI)")
    o.add_argument("--dry-run", action="store_true", help="print the expanded configs and exit")
    o.add_argument("--merge", nargs="+", metavar="RESULTS.json", help="merge results JSON files of different machines into one table (needs --out and distinct --label per machine); runs nothing")
    o.add_argument("--self-test", action="store_true", help="check the metric functions and exit")
    return p


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "_worker":
        return worker_main(sys.argv[2], sys.argv[3])
    if len(sys.argv) > 1 and sys.argv[1] == "_prepare":
        return prepare_main(sys.argv[2], sys.argv[3])
    if len(sys.argv) > 1 and sys.argv[1] == "_info":
        print(json.dumps(library_versions()))
        return 0
    args = build_parser().parse_args()
    if args.self_test:
        return self_test()
    if args.merge:
        return merge_main(args)
    if not args.data:
        raise SystemExit("--data (or env ASR_BENCH_DATA) is required")
    if args.repeat < 1:
        raise SystemExit("--repeat must be at least 1")
    return run_matrix(args)


if __name__ == "__main__":
    sys.exit(main())
