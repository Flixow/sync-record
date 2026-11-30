// Speech recognition through faster-whisper (CTranslate2, MIT) in a small long-lived Python worker, one per job.
// The model is loaded once per job and the worker answers requests as lines of JSON on its stdin and stdout; with
// more than one worker slot two requests decode at the same time on one shared copy of the weights.
// The engine only ever sees speech chunks of at most ~28 s that the voice activity step cut out, so silence costs
// nothing and a silent track produces no text. The spike (scripts/asr-spike) chose it over whisper.cpp and Parakeet:
// it meets the word-error gates in English and Polish and its word times are the closest to the reference.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Config } from "../config.js";
import { CanceledError, LineProcess, ToolError, type ToolContext } from "./exec.js";
import { memoryCapacityBytes, modelsFittingIn, smallestTierBytes } from "./memory.js";

export const ASR_SAMPLE_RATE = 16_000;

export interface AsrWord {
  w: string;
  /** Seconds from the start of the chunk. */
  s: number;
  e: number;
}

/** What one job asks of the engine: CPU threads for each decoder and how many decoders run side by side. */
export interface AsrOptions {
  threads: number;
  workers: number;
}

/** The model of one job, loaded once. Requests may overlap: up to `AsrOptions.workers` decode at the same time. */
export interface AsrSession {
  /** Transcribes 16 kHz mono WAV files; one list of words per file. `lang` null lets the engine detect the language of each file. */
  transcribe(files: string[], lang: string | null): Promise<AsrWord[][]>;
  /** The language most of the given files are spoken in. */
  detectLanguage(files: string[]): Promise<string>;
  /** Ends the worker and frees the model. */
  close(): Promise<void>;
}

export interface AsrEngine {
  readonly id: string;
  /** The model in use (after a fall-back for lack of memory, the one that runs now). */
  readonly model: string;
  /** Loads the model (downloads it into the models directory on first use) and returns the session of the job. */
  open(ctx: ToolContext, options: AsrOptions): Promise<AsrSession>;
}

const MODEL_NAME = /^[A-Za-z0-9._/-]+$/;

/** Little-endian 16-bit mono WAV around raw PCM. */
export function wavFile(pcm: Buffer, sampleRate = ASR_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function writeWav(file: string, pcm: Buffer): Promise<void> {
  await writeFile(file, wavFile(pcm));
}

/**
 * The worker. argv[1] is the JSON setup; it prints {"ready": true} once the model is loaded, then answers one JSON line per
 * request line: {"id", "op": "transcribe" | "detect", "files", "lang"} -> {"id", "files": [...]} or {"id", "error"}.
 * Its real stdout is kept for the protocol and fd 1 points at stderr, so a library that prints cannot corrupt a reply.
 */
export const WORKER = String.raw`
import json, os, sys, threading, wave
from concurrent.futures import ThreadPoolExecutor
import numpy as np
cfg = json.loads(sys.argv[1])
proto = os.fdopen(os.dup(1), "w", encoding="utf8")
os.dup2(2, 1)
from faster_whisper import WhisperModel
model = WhisperModel(cfg["model"], device="cpu", compute_type=cfg["compute"], cpu_threads=cfg["threads"], num_workers=cfg["workers"], download_root=cfg["root"])
lock = threading.Lock()
def emit(message):
    with lock:
        proto.write(json.dumps(message) + "\n")
        proto.flush()
def load(path):
    with wave.open(path, "rb") as wav:
        return np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
def serve(req):
    try:
        out = []
        for path in req.get("files", []):
            audio = load(path)
            if req["op"] == "detect":
                lang, prob, _ = model.detect_language(audio)
                out.append({"lang": lang, "prob": float(prob), "sec": len(audio) / 16000.0})
                continue
            segments, info = model.transcribe(audio, language=req.get("lang"), word_timestamps=True, vad_filter=False, beam_size=1, condition_on_previous_text=False, temperature=0.0)
            words = [{"w": w.word.strip(), "s": w.start, "e": w.end} for seg in segments for w in seg.words if w.word.strip()]
            out.append({"lang": info.language, "words": words})
        emit({"id": req["id"], "files": out})
    except Exception as exc:
        emit({"id": req["id"], "error": repr(exc)})
emit({"ready": True})
pool = ThreadPoolExecutor(max_workers=cfg["workers"])
for line in sys.stdin:
    line = line.strip()
    if line:
        pool.submit(serve, json.loads(line))
pool.shutdown(wait=True)
`;

interface WorkerFile {
  lang: string;
  words?: AsrWord[];
  prob?: number;
  sec?: number;
}

interface Reply {
  ready?: true;
  id?: number;
  files?: WorkerFile[];
  error?: string;
}

const mib = (bytes: number): number => Math.round(bytes / 1024 ** 2);

const wasKilled = (error: unknown): boolean => error instanceof ToolError && (error.signal === "SIGKILL" || error.code === 137);

/** One worker process: loads the model, then takes requests until it is closed or dies (which fails every request still waiting). */
class WhisperWorker {
  private readonly process: LineProcess;
  private readonly waiting = new Map<number, { resolve: (files: WorkerFile[]) => void; reject: (error: Error) => void }>();
  private nextId = 1;
  private readonly ready: Promise<void>;
  /** Why the worker is gone (null while it lives): a request that comes after that fails at once instead of waiting for an answer that cannot come. */
  private gone: Error | null = null;

  constructor(ctx: ToolContext, python: string, setup: Record<string, unknown>, env: Record<string, string>) {
    let ready: () => void = () => undefined;
    let notReady: (error: Error) => void = () => undefined;
    this.ready = new Promise<void>((resolve, reject) => {
      ready = resolve;
      notReady = reject;
    });
    this.process = LineProcess.start(
      ctx,
      python,
      ["-c", WORKER, JSON.stringify(setup)],
      (line) => {
        let reply: Reply;
        try {
          reply = JSON.parse(line) as Reply;
        } catch {
          return; // a stray line that is not ours
        }
        if (reply.ready) {
          ready();
          return;
        }
        const entry = typeof reply.id === "number" ? this.waiting.get(reply.id) : undefined;
        if (!entry || typeof reply.id !== "number") return;
        this.waiting.delete(reply.id);
        if (reply.error !== undefined) entry.reject(new Error(`speech engine failed: ${reply.error}`));
        else entry.resolve(reply.files ?? []);
      },
      { env },
    );
    void this.process.exited.then((ended) => {
      const error = ended ?? new Error("the speech worker ended");
      this.gone = error;
      notReady(error);
      for (const entry of this.waiting.values()) entry.reject(error);
      this.waiting.clear();
    });
    this.ready.catch(() => undefined);
  }

  /** Resolves when the model is loaded; rejects with how the worker died if it did not get there. */
  loaded(): Promise<void> {
    return this.ready;
  }

  request(op: "transcribe" | "detect", files: string[], lang: string | null): Promise<WorkerFile[]> {
    return new Promise((resolve, reject) => {
      if (this.gone) {
        reject(this.gone);
        return;
      }
      const id = this.nextId++;
      this.waiting.set(id, { resolve, reject });
      this.process.send(JSON.stringify({ id, op, files, lang }));
    });
  }

  async close(): Promise<void> {
    this.process.stop();
    await this.process.exited;
  }
}

export class FasterWhisperEngine implements AsrEngine {
  readonly id = "faster-whisper";
  private readonly candidates: string[];
  private readonly explicit: boolean;
  private index = 0;

  constructor(
    private readonly config: Config,
    private readonly capacityBytes: number | null = memoryCapacityBytes(),
  ) {
    const chosen = config.post.asr.model;
    this.explicit = chosen !== null;
    if (chosen !== null && (!MODEL_NAME.test(chosen) || chosen.includes(".."))) throw new Error("ASR_MODEL is not a valid model name");
    this.candidates = chosen === null ? modelsFittingIn(capacityBytes) : [chosen];
  }

  get model(): string {
    return this.candidates[this.index] ?? "none";
  }

  tooLittleMemory(detail?: string): Error {
    const have = this.capacityBytes === null ? "unknown" : `${mib(this.capacityBytes)} MiB`;
    return new Error(
      `Not enough memory for speech recognition: ${have} available to the server, the smallest model needs about ${mib(smallestTierBytes())} MiB.` +
        (detail ? ` ${detail}` : "") +
        " Free memory or give the container (and the Docker VM) more.",
    );
  }

  /** Starts a worker for the model in use, or throws when no model is left to try. */
  async launch(ctx: ToolContext, options: AsrOptions): Promise<WhisperWorker> {
    if (this.index >= this.candidates.length) throw this.tooLittleMemory();
    const root = this.config.post.modelsDir;
    await mkdir(root, { recursive: true });
    const setup = { model: this.model, compute: this.config.post.asr.computeType, root, threads: options.threads, workers: options.workers };
    // The job's `pid` slot names the tool the job runs right now and ffmpeg starts and ends beside the worker, so the worker is not
    // reported there: it ends by itself when its stdin closes, which is what happens when the server process dies.
    const worker = new WhisperWorker({ ...ctx, onPid: () => undefined }, this.config.post.asr.python, setup, { HF_HUB_DISABLE_TELEMETRY: "1", HF_HOME: path.join(root, "hf"), TOKENIZERS_PARALLELISM: "false" });
    try {
      await worker.loaded();
    } catch (error) {
      await worker.close();
      if (error instanceof ToolError && error.code === null && /ENOENT/.test(error.message)) {
        throw new Error(`speech engine not found: ${this.config.post.asr.python} (set ASR_PYTHON to a Python with faster-whisper installed)`, { cause: error });
      }
      throw error;
    }
    return worker;
  }

  /** The system killed the worker of the model in use: the next smaller model is tried, or the job fails with the reason. */
  demote(error: unknown): void {
    const model = this.model;
    const detail = `Model ${model} was killed by the system. (${error instanceof Error ? error.message : "SIGKILL"})`;
    if (this.explicit || this.index + 1 >= this.candidates.length) throw this.tooLittleMemory(detail);
    console.warn(`speech model ${model} was killed for lack of memory, falling back to ${this.candidates[this.index + 1]}`);
    this.index += 1;
  }

  async open(ctx: ToolContext, options: AsrOptions): Promise<AsrSession> {
    const session = new WhisperSession(this, ctx, options);
    await session.start();
    return session;
  }
}

class WhisperSession implements AsrSession {
  private current: Promise<WhisperWorker> | null = null;
  private closed = false;
  /** Set when no smaller model is left: every request, also the ones already waiting, fails with it instead of loading the same model again. */
  private fatal: Error | null = null;

  constructor(
    private readonly engine: FasterWhisperEngine,
    private readonly ctx: ToolContext,
    private readonly options: AsrOptions,
  ) {}

  /** Loads the model now, so a missing engine or too little memory fails before any audio work is done. */
  async start(): Promise<void> {
    await this.request("transcribe", [], null);
  }

  /** Runs one request; if the system kills the worker the next smaller model takes over and the request runs again. */
  private async request(op: "transcribe" | "detect", files: string[], lang: string | null): Promise<WorkerFile[]> {
    for (;;) {
      if (this.closed) throw new CanceledError();
      if (this.fatal) throw this.fatal;
      const attempt = (this.current ??= this.engine.launch(this.ctx, this.options));
      try {
        const worker = await attempt;
        return await worker.request(op, files, lang);
      } catch (error) {
        if (!wasKilled(error)) throw error;
        if (this.current === attempt) {
          this.current = null;
          try {
            this.engine.demote(error);
          } catch (fatal) {
            this.fatal = fatal instanceof Error ? fatal : new Error(String(fatal));
            throw this.fatal;
          }
        }
      }
    }
  }

  async transcribe(files: string[], lang: string | null): Promise<AsrWord[][]> {
    if (files.length === 0) return [];
    return (await this.request("transcribe", files, lang)).map((file) => file.words ?? []);
  }

  async detectLanguage(files: string[]): Promise<string> {
    if (files.length === 0) return "en";
    const votes = new Map<string, number>();
    for (const file of await this.request("detect", files, null)) votes.set(file.lang, (votes.get(file.lang) ?? 0) + (file.prob ?? 1) * (file.sec ?? 1));
    return [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "en";
  }

  async close(): Promise<void> {
    this.closed = true;
    const attempt = this.current;
    this.current = null;
    if (attempt) await (await attempt.catch(() => null))?.close();
  }
}
