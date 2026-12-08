import { mkdir, open, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { EMPTY_TRANSCRIPT, mediaStartMs, type JobRecord, type ProjectSource } from "../../shared/project.js";
import { DEFAULT_DEDUPE, TRANSCRIPT_SCHEMA_VERSION, dedupeBleed, wordKey, type PartialTranscript, type TranscriptFile, type TranscriptWord } from "../../shared/transcript.js";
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
/** A partial transcript of an older server: removed when a transcript job starts or ends (the running job's words live in memory, `livePartial`). */
export const TRANSCRIPT_PARTIAL_FILE = "transcript.partial.json";
/** Chunks handed to the engine in one request: small, so the first words show early and the decoders share the work evenly. */
const BATCH = 4;
/** The words of the running job are published at most this often. */
const PARTIAL_EVERY_MS = 2000;
const BYTES_PER_MS = (ASR_SAMPLE_RATE / 1000) * 2;

const LANG = /^(auto|[a-z]{2,3})$/;

/** A quiet microphone is lifted for the engine too (modestly and without clipping: see `asrLiftFilter`). */
const liftArgs = (boost: number): string[] => (boost > 0 ? ["-af", asrLiftFilter(boost)] : []);

/**
 * Cuts the packed chunk (speech parts separated by silence) out of a raw PCM file whose first sample is at project time `fileStartMs` (a track
 * conformed without padding). What lies before the file's start, or after its end, is silence.
 */
export async function chunkPcm(handle: Pick<FileHandle, "read">, chunk: Chunk, pad: number, fileStartMs = 0): Promise<Buffer> {
  const out = Buffer.alloc(Math.ceil(chunk.lengthMs * BYTES_PER_MS) + pad * 2);
  for (const part of chunk.parts) {
    let length = Math.floor(((part.endMs - part.startMs) * BYTES_PER_MS) / 2) * 2;
    let at = Math.floor((part.atMs * BYTES_PER_MS) / 2) * 2;
    let position = Math.floor(((part.startMs - fileStartMs) * BYTES_PER_MS) / 2) * 2;
    if (position < 0) {
      // the buffer is zeroed already: the part of the chunk before the file's first sample stays silent
      const before = Math.min(length, -position);
      at += before;
      length -= before;
      position = 0;
    }
    if (length <= 0) continue;
    const { bytesRead } = await handle.read(out, at, length, position);
    if (bytesRead < length) out.fill(0, at + bytesRead, at + length);
  }
  return out;
}

/** The words a running transcript job has published, by session (the page asks for the ones after those it has: `livePartial`). */
const running = new Map<string, Omit<PartialTranscript, "from" | "total">>();

/**
 * What the running transcript job of `sid` has so far, from word `since` on; null when no job runs. Served from memory: the page asks every
 * few seconds during a job of hours, and the whole list (tens of thousands of words) was read, parsed and sent again every time (S-1160).
 */
export function livePartial(sid: string, since: number): PartialTranscript | null {
  const live = running.get(sid);
  if (!live) return null;
  const from = Math.max(0, Math.min(since, live.words.length));
  return { ...live, words: live.words.slice(from), from, total: live.words.length };
}

/**
 * Interleaves the speakers' tasks (first batch of each speaker, then the second of each, ...): two decoders then work on two speakers at
 * once, and the published transcript grows on every speaker's timeline at the same pace.
 */
export function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  const longest = Math.max(0, ...lists.map((list) => list.length));
  for (let index = 0; index < longest; index++) for (const list of lists) if (index < list.length) out.push(list[index] as T);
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
      // what the engine hears: the recording of each track, not the timeline around it (a file of an older conform is the whole timeline)
      const audioSec = sources.reduce((sum, source) => sum + (source.audio.startMs === undefined ? (levels.get(source.id)?.length ?? 0) * 0.02 : source.timelineDurationMs / 1000), 0);
      const speakerIds = [...new Set(sources.map((source) => source.participantId))];
      const speakers = speakerIds.map((pid) => ({ pid, name: project.participants.find((participant) => participant.id === pid)?.name ?? pid }));
      const levelOf = (id: string): Int8Array | null => levels.get(id) ?? null;

      // The work is cut into small batches that the decoders take in turn, so two decoders are busy even when one speaker did most of the talking,
      // and the speakers' batches alternate, so the decoders work on both speakers at once.
      interface Task {
        entry: (typeof plans)[number];
        from: number;
        words: TranscriptWord[] | null;
      }
      const perSpeaker = plans.map((entry) => Array.from({ length: Math.ceil(entry.chunks.length / BATCH) }, (_, index): Task => ({ entry, from: index * BATCH, words: null })));
      const tasks: Task[] = interleave(perSpeaker);
      const pcm = new Map<string, Promise<FileHandle>>();
      const pcmOf = (source: ProjectSource & { audio: NonNullable<ProjectSource["audio"]> }): Promise<FileHandle> => {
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
      // the live transcript: words before `publishedUntil` (project ms) are published, in time order, and stay as they are
      const published: TranscriptWord[] = [];
      let publishedUntil = Number.NEGATIVE_INFINITY;
      let bleedDropped = 0;
      /**
       * Project time before which no word can come any more: the start of the earliest batch that is not decoded yet, over all speakers (each
       * speaker's batches run in time order). Less the de-duplication window, the words before it are final in what they are and in their order.
       */
      const settledMs = (): number => {
        let earliest = Number.POSITIVE_INFINITY;
        for (const list of perSpeaker) {
          const pending = list.find((task) => task.words === null);
          if (pending) earliest = Math.min(earliest, pending.entry.chunks[pending.from]?.parts[0]?.startMs ?? Number.POSITIVE_INFINITY);
        }
        return earliest - DEFAULT_DEDUPE.windowMs;
      };

      /** A publish that came too soon after the last one runs when the interval is over, so the last decoded batches are never left out. */
      let trailing: NodeJS.Timeout | undefined;

      /** What exists so far, for the page to show while the job runs (`livePartial`). At most every `PARTIAL_EVERY_MS`; the list only grows. */
      const publishPartial = (): void => {
        const now = Date.now();
        if (failed) return;
        if (now - lastPartial < PARTIAL_EVERY_MS) {
          trailing ??= setTimeout(() => {
            trailing = undefined;
            publishPartial();
          }, PARTIAL_EVERY_MS - (now - lastPartial));
          return;
        }
        lastPartial = now;
        const until = settledMs();
        if (until > publishedUntil) {
          // a word's fate depends only on the words within the window before it: the published ones further back need not be looked at again
          const recent = tasks.flatMap((task) => (task.words ?? []).filter((word) => word.s >= publishedUntil - DEFAULT_DEDUPE.windowMs));
          const snapshot = dedupeBleed(recent, levelOf);
          const inRange = (word: TranscriptWord): boolean => word.s >= publishedUntil && word.s < until;
          const before = published.length;
          for (const word of snapshot.words) if (inRange(word)) published.push(word);
          bleedDropped += recent.filter(inRange).length - (published.length - before);
          publishedUntil = until;
        }
        running.set(sid, {
          schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
          run: job.id,
          lang: lang ?? requested,
          engine: deps.engine.id,
          model: deps.engine.model,
          createdAtMs: now,
          speakers,
          words: published,
          bleedDropped,
          stats: { engineWallSec: engineWallMs / 1000, speechSec, audioSec },
          progress: { doneChunks, totalChunks, speakers: speakerIds.map((pid) => ({ pid, doneMs: plans.filter((entry) => entry.source.participantId === pid).reduce((sum, entry) => sum + (doneMs.get(entry.source.id) ?? 0), 0), totalMs: plans.filter((entry) => entry.source.participantId === pid).reduce((sum, entry) => sum + entry.speechMs, 0) })) },
        });
      };

      const run = async (task: Task): Promise<void> => {
        const { source, chunks } = task.entry;
        const batch = chunks.slice(task.from, task.from + BATCH);
        const handle = await pcmOf(source);
        const files: string[] = [];
        for (const [index, chunk] of batch.entries()) {
          const file = path.join(work, `${source.id}-${task.from + index}.wav`);
          await writeWav(file, await chunkPcm(handle, chunk, 0, mediaStartMs(source.audio)));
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
      // every batch is decoded: no publish is left to come (the finished transcript replaces the live one)
      clearTimeout(trailing);
      for (const handle of pcm.values()) await handle.then((file) => file.close(), () => undefined);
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
      running.delete(sid);
      await session?.close();
      await rm(path.join(dir, TRANSCRIPT_PARTIAL_FILE), { force: true });
      await rm(work, { recursive: true, force: true });
    }
  };
}
