import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { EMPTY_TRANSCRIPT, type JobRecord, type ProjectSource } from "../../shared/project.js";
import { TRANSCRIPT_SCHEMA_VERSION, dedupeBleed, wordKey, type PartialTranscript, type TranscriptFile, type TranscriptWord } from "../../shared/transcript.js";
import { dropNoiseSegments, referenceDb } from "../../shared/mic-balance.js";
import { DEFAULT_VAD, chunkSpanToTrack, detectSpeech, packChunks, type Chunk } from "../../shared/vad.js";
import type { Config } from "../config.js";
import { ASR_SAMPLE_RATE, writeWav, type AsrEngine, type AsrSession } from "./asr.js";
import { ffmpeg } from "./exec.js";
import { asrLiftFilter, microphoneLevels } from "./mic-levels.js";
import { memoryCapacityBytes, planAsr } from "./memory.js";
import type { JobContext } from "./jobs.js";
import { writeJson, type ProjectStore } from "./projects.js";

export interface TranscribeDeps {
  config: Config;
  store: ProjectStore;
  engine: AsrEngine;
  cpus: number;
}

export const TRANSCRIPT_FILE = "transcript.json";
/** What the transcript job has so far; exists only while it runs. */
export const TRANSCRIPT_PARTIAL_FILE = "transcript.partial.json";
/** Chunks handed to the engine in one request: small, so the first words show early and the decoders share the work evenly. */
const BATCH = 4;
/** The partial transcript is rewritten at most this often while the job runs. */
const PARTIAL_EVERY_MS = 2000;
const BYTES_PER_MS = (ASR_SAMPLE_RATE / 1000) * 2;

const LANG = /^(auto|[a-z]{2,3})$/;

/** A quiet microphone is lifted for the engine too (modestly and without clipping: see `asrLiftFilter`). */
const liftArgs = (boost: number): string[] => (boost > 0 ? ["-af", asrLiftFilter(boost)] : []);

/** Cuts the packed chunk (speech parts separated by silence) out of a raw PCM file. */
async function chunkPcm(handle: Awaited<ReturnType<typeof open>>, chunk: Chunk, pad: number): Promise<Buffer> {
  const out = Buffer.alloc(Math.ceil(chunk.lengthMs * BYTES_PER_MS) + pad * 2);
  for (const part of chunk.parts) {
    const length = Math.floor(((part.endMs - part.startMs) * BYTES_PER_MS) / 2) * 2;
    const at = Math.floor((part.atMs * BYTES_PER_MS) / 2) * 2;
    const { bytesRead } = await handle.read(out, at, length, Math.floor((part.startMs * BYTES_PER_MS) / 2) * 2);
    if (bytesRead < length) out.fill(0, at + bytesRead, at + length);
  }
  return out;
}

/**
 * Transcript: voice activity per track (with the cross-track test that drops speaker bleed), chunks of speech to the
 * engine, words mapped back to the project timeline, then a de-duplication pass for what bleed still got through.
 */
export function transcribeHandler(deps: TranscribeDeps) {
  return async (ctx: JobContext, job: JobRecord): Promise<Record<string, unknown>> => {
    const startedAt = Date.now();
    const sid = job.sid;
    const dir = deps.store.dir(sid);
    const requested = typeof job.params.lang === "string" ? job.params.lang : "auto";
    if (!LANG.test(requested)) throw new Error("invalid language");
    await deps.store.update(sid, (project) => {
      project.transcript = { ...EMPTY_TRANSCRIPT, status: "running", atMs: Date.now() };
    });
    const work = path.join(dir, "tmp", job.id);
    let session: AsrSession | null = null;
    await rm(path.join(dir, TRANSCRIPT_PARTIAL_FILE), { force: true });
    try {
      await mkdir(work, { recursive: true });
      const project = await deps.store.require(sid);
      const sources = project.sources.filter((source): source is ProjectSource & { audio: NonNullable<ProjectSource["audio"]> } => source.audio !== null && source.kind === "audio");
      if (sources.length === 0) throw new Error("no conformed audio: run the conform job first");

      ctx.progress(0.01, "model");
      const plan = planAsr({ cpus: deps.cpus, threads: deps.config.post.threads, workers: deps.config.post.asr.workers, capacityBytes: memoryCapacityBytes(), model: deps.engine.model });
      session = await deps.engine.open(ctx, plan);
      const asr: AsrSession = session;

      const { levels, boosts } = await microphoneLevels(project, dir);

      // plan: speech chunks per source
      const plans = sources.map((source) => {
        const own = levels.get(source.id) as Int8Array;
        const others = sources.filter((other) => other.participantId !== source.participantId).map((other) => levels.get(other.id) as Int8Array);
        let segments = detectSpeech(own, DEFAULT_VAD, others);
        // a lifted microphone has its noise lifted too: segments that stay far under its speech are not sent to the engine
        const reference = (boosts.get(source.id) ?? 0) > 0 ? referenceDb(own) : null;
        if (reference !== null) segments = dropNoiseSegments(segments, own, reference);
        const chunks = packChunks(segments);
        return { source, chunks, speechMs: chunks.reduce((sum, chunk) => sum + chunk.parts.reduce((s, part) => s + (part.endMs - part.startMs), 0), 0) };
      });
      const totalChunks = plans.reduce((sum, entry) => sum + entry.chunks.length, 0);
      const speechSec = plans.reduce((sum, entry) => sum + entry.speechMs, 0) / 1000;
      const audioSec = sources.reduce((sum, source) => sum + (levels.get(source.id)?.length ?? 0) * 0.02, 0);
      const speakerIds = [...new Set(sources.map((source) => source.participantId))];
      const speakers = speakerIds.map((pid) => ({ pid, name: project.participants.find((participant) => participant.id === pid)?.name ?? pid }));
      const levelOf = (id: string): Int8Array | null => levels.get(id) ?? null;

      // The work is cut into small batches that the decoders take in turn, so two decoders are busy even when one speaker did most of the talking.
      interface Task {
        entry: (typeof plans)[number];
        from: number;
        words: TranscriptWord[] | null;
      }
      const tasks: Task[] = plans.flatMap((entry) => Array.from({ length: Math.ceil(entry.chunks.length / BATCH) }, (_, index): Task => ({ entry, from: index * BATCH, words: null })));
      const pcm = new Map<string, Promise<Awaited<ReturnType<typeof open>>>>();
      const pcmOf = (source: ProjectSource & { audio: NonNullable<ProjectSource["audio"]> }): Promise<Awaited<ReturnType<typeof open>>> => {
        let handle = pcm.get(source.id);
        if (!handle) {
          const pcmFile = path.join(work, `${source.id}.pcm`);
          handle = ffmpeg(ctx, { ffmpegPath: deps.config.ffmpegPath, threads: ctx.threads }, ["-i", path.join(dir, source.audio.file), ...liftArgs(boosts.get(source.id) ?? 0), "-ac", "1", "-ar", String(ASR_SAMPLE_RATE), "-f", "s16le", "-threads", String(ctx.threads), pcmFile]).then(() => open(pcmFile, "r"));
          pcm.set(source.id, handle);
        }
        return handle;
      };

      let lang = requested === "auto" ? null : requested;
      let detecting: Promise<string> | null = null;
      // wall time in which at least one decode ran: the lanes overlap, so their times must not be added up
      let engineWallMs = 0;
      let decoding = 0;
      let decodingSince = 0;
      let doneChunks = 0;
      const doneMs = new Map<string, number>();
      let failed = false;
      let lastPartial = 0;
      let partialWrite: Promise<void> = Promise.resolve();

      /** What exists so far, for the page to show while the job runs. Written at most every `PARTIAL_EVERY_MS`, never in parallel with itself. */
      const publishPartial = (): void => {
        const now = Date.now();
        if (failed || now - lastPartial < PARTIAL_EVERY_MS) return;
        lastPartial = now;
        const soFar = tasks.flatMap((task) => task.words ?? []);
        const snapshot = dedupeBleed(soFar, levelOf);
        const partial: PartialTranscript = {
          schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
          lang: lang ?? requested,
          engine: deps.engine.id,
          model: deps.engine.model,
          createdAtMs: now,
          speakers,
          words: snapshot.words,
          bleedDropped: snapshot.dropped,
          stats: { engineWallSec: engineWallMs / 1000, speechSec, audioSec },
          progress: { doneChunks, totalChunks, speakers: speakerIds.map((pid) => ({ pid, doneMs: plans.filter((entry) => entry.source.participantId === pid).reduce((sum, entry) => sum + (doneMs.get(entry.source.id) ?? 0), 0), totalMs: plans.filter((entry) => entry.source.participantId === pid).reduce((sum, entry) => sum + entry.speechMs, 0) })) },
        };
        partialWrite = partialWrite.then(() => writeJson(path.join(dir, TRANSCRIPT_PARTIAL_FILE), partial)).catch(() => undefined);
      };

      const run = async (task: Task): Promise<void> => {
        const { source, chunks } = task.entry;
        const batch = chunks.slice(task.from, task.from + BATCH);
        const handle = await pcmOf(source);
        const files: string[] = [];
        for (const [index, chunk] of batch.entries()) {
          const file = path.join(work, `${source.id}-${task.from + index}.wav`);
          await writeWav(file, await chunkPcm(handle, chunk, 0));
          files.push(file);
        }
        const language = requested === "auto" ? await (detecting ??= asr.detectLanguage(files.slice(0, 3)).then((found) => (lang = found))) : requested;
        if (decoding++ === 0) decodingSince = Date.now();
        let results: Awaited<ReturnType<typeof asr.transcribe>>;
        try {
          results = await asr.transcribe(files, language);
        } finally {
          if (--decoding === 0) engineWallMs += Date.now() - decodingSince;
        }
        const taskWords: TranscriptWord[] = [];
        for (const [index, result] of results.entries()) {
          const chunk = batch[index];
          if (!chunk) continue;
          for (const word of result) {
            if (wordKey(word.w) === "") continue;
            const span = chunkSpanToTrack(chunk, word.s * 1000, word.e * 1000);
            const start = span.startMs;
            const end = Math.max(start + 20, span.endMs);
            taskWords.push({ t: word.w, s: Math.round(start), e: Math.round(end), src: source.id, pid: source.participantId });
          }
        }
        for (const file of files) await rm(file, { force: true });
        task.words = taskWords;
        doneChunks += batch.length;
        doneMs.set(source.id, (doneMs.get(source.id) ?? 0) + batch.reduce((sum, chunk) => sum + chunk.parts.reduce((s, part) => s + (part.endMs - part.startMs), 0), 0));
        ctx.progress(0.1 + 0.88 * (doneChunks / Math.max(1, totalChunks)), `${source.participantName}`);
        publishPartial();
      };

      let next = 0;
      const lane = async (): Promise<void> => {
        for (;;) {
          const task = tasks[next++];
          if (!task || failed) return;
          try {
            await run(task);
          } catch (error) {
            failed = true;
            throw error;
          }
        }
      };
      const lanes = await Promise.allSettled(Array.from({ length: Math.max(1, plan.workers) }, lane));
      for (const handle of pcm.values()) await handle.then((file) => file.close(), () => undefined);
      await partialWrite;
      const broken = lanes.find((result) => result.status === "rejected");
      if (broken) throw broken.reason;
      const words = tasks.flatMap((task) => task.words ?? []);

      const deduped = dedupeBleed(words, (id) => levels.get(id) ?? null);
      const transcript: TranscriptFile = {
        schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
        lang: lang ?? requested,
        engine: deps.engine.id,
        model: deps.engine.model,
        createdAtMs: Date.now(),
        speakers,
        words: deduped.words,
        bleedDropped: deduped.dropped,
        stats: { engineWallSec: engineWallMs / 1000, speechSec, audioSec },
      };
      await writeJson(path.join(dir, TRANSCRIPT_FILE), transcript);
      const wallMs = Date.now() - startedAt;
      await deps.store.update(sid, (draft) => {
        draft.transcript = { status: "done", lang: transcript.lang, engine: transcript.engine, model: transcript.model, wordCount: transcript.words.length, atMs: Date.now(), wallMs, error: null };
      });
      return { words: transcript.words.length, bleedDropped: deduped.dropped, lang: transcript.lang, engineWallSec: transcript.stats.engineWallSec, speechSec };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await deps.store.update(sid, (draft) => {
        draft.transcript = { ...EMPTY_TRANSCRIPT, status: "failed", atMs: Date.now(), error: message };
      }).catch((writeError: unknown) => console.error(`transcript of ${sid}: the failure could not be written now (the job queue writes it again): ${writeError instanceof Error ? writeError.message : String(writeError)}`));
      throw error;
    } finally {
      await session?.close();
      await rm(path.join(dir, TRANSCRIPT_PARTIAL_FILE), { force: true });
      await rm(work, { recursive: true, force: true });
    }
  };
}
