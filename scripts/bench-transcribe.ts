// Runs the product's transcript job on speech fixtures and writes what the gates need. Usage:
//   ASR_PYTHON=<python with faster-whisper> tsx scripts/bench-transcribe.ts --asr <spike work dir> --lang en|pl --dir <work dir>
//   ASR_PYTHON=<python with faster-whisper> tsx scripts/bench-transcribe.ts --manifest <manifest.json> [--data <dir>] [--lang pl] [--repeat 3] --dir <work dir>
// Spike mode sessions: "clean" (track_A, track_B, a silent track) and "bleed" (bleed_A, bleed_B). Output: <dir>/result-<lang>.json
// Manifest mode: the sessions of a scripts/asr-bench manifest (see scripts/asr-bench/README.md), each track one participant. Output: <dir>/result-manifest.json
// --repeat N: the transcribe job runs N times per session (conform once). Every session result keeps its keys from the last run and adds
//   `runs` (per run wall, engine, conform, peak child memory) and `median` of those.
// Peak child memory (peakChildMb) is the highest sum of VmHWM over the whole process tree below this script (every tool and speech worker the job starts):
// the product runs several python workers at once.
import { execFileSync } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../src/server/config.js";
import { PostProduction } from "../src/server/post/index.js";
import { createStorage } from "../src/server/storage/index.js";
import { duplicateRate, type TranscriptFile } from "../src/shared/transcript.js";
import { makeSyntheticSession } from "../tests/support/synthetic.js";

const arg = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
};
const asr = path.resolve(arg("asr", "."));
const manifestPath = arg("manifest", "");
const langGiven = process.argv.includes("--lang");
const lang = arg("lang", "en");
const repeat = Math.max(1, Math.floor(Number(arg("repeat", "1"))) || 1);
const dir = path.resolve(arg("dir", "./bench-asr"));

interface BenchManifest {
  sessions: { id: string; lang?: string; tracks: { speaker: string; audio: string }[] }[];
}
interface BenchSession {
  name: string;
  lang: string;
  files: { file: string; speaker: string }[];
}

async function loadSessions(): Promise<BenchSession[]> {
  if (manifestPath !== "") {
    const manifestFile = path.resolve(manifestPath);
    const data = path.resolve(arg("data", path.dirname(manifestFile)));
    const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as BenchManifest;
    return manifest.sessions.map((session) => ({
      name: session.id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "session",
      lang: langGiven ? lang : (session.lang ?? lang),
      files: session.tracks.map((track) => ({ file: path.resolve(data, track.audio), speaker: track.speaker })),
    }));
  }
  const fixture = path.join(asr, `fix-${lang}`);
  const names = ["Anna", "Bartek", "Silent"];
  return [
    { name: "clean", files: ["track_A.wav", "track_B.wav", "silent.wav"] },
    { name: "bleed", files: ["bleed_A.wav", "bleed_B.wav"] },
  ].map((spec) => ({ name: spec.name, lang, files: spec.files.map((file, index) => ({ file: path.join(fixture, file), speaker: names[index] ?? "X" })) }));
}

const sessions = await loadSessions();
const resultName = manifestPath !== "" ? "manifest" : lang;

process.env.TOKEN_SIGNING_SECRET = "bench-secret-0123456789";
process.env.STORAGE_LOCAL_DIR = dir;
process.env.POST_MIN_FREE_GB = "0";
const config = loadConfig();
const post = new PostProduction(config, createStorage(config));
await post.ready;

const durationOf = (file: string): number => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).toString().trim());

interface ProcRow {
  ppid: number;
  pgid: number;
}

/** Sum of VmHWM (MB) over the live descendants of `root` (the bench process: the job's tools and the speech worker are its children), and how many there are. */
async function treePeakMb(root: number): Promise<{ mb: number; procs: number }> {
  const table = new Map<number, ProcRow>();
  let names: string[];
  try {
    names = await readdir("/proc");
  } catch {
    return { mb: 0, procs: 0 };
  }
  await Promise.all(
    names
      .filter((name) => /^\d+$/.test(name))
      .map(async (name) => {
        try {
          const stat = await readFile(`/proc/${name}/stat`, "utf8");
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          table.set(Number(name), { ppid: Number(fields[1]), pgid: Number(fields[2]) });
        } catch {
          // the process ended while we looked
        }
      }),
  );
  const inJob = (pid: number): boolean => {
    for (let node = pid, depth = 0; depth < 64; depth += 1) {
      const row = table.get(node);
      if (!row) return false;
      if (node === root || row.pgid === root) return true;
      node = row.ppid;
    }
    return false;
  };
  const members = [...table.keys()].filter((pid) => pid !== process.pid && inJob(pid));
  const sizes = await Promise.all(
    members.map(async (pid) => {
      try {
        return Number(/VmHWM:\s+(\d+)/.exec(await readFile(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0) / 1024;
      } catch {
        return 0;
      }
    }),
  );
  return { mb: sizes.reduce((sum, size) => sum + size, 0), procs: sizes.filter((size) => size > 0).length };
}

const median = (values: number[]): number | null => {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] ?? null) : (((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
};

const result: Record<string, unknown> = { lang: manifestPath !== "" ? "manifest" : lang, repeat };
for (const [sessionIndex, session] of sessions.entries()) {
  const sid = `bench-${session.name}-${session.lang}-${String(sessionIndex + 1).padStart(4, "0")}`;
  const longest = Math.max(...session.files.map((track) => durationOf(track.file)));
  await makeSyntheticSession({
    sessionId: sid,
    storageDir: dir,
    durationSec: longest,
    participants: session.files.map((track) => ({ name: track.speaker, startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: false, audioFile: track.file })),
    eventsMs: [],
  });
  await post.store.create(sid);
  const conformStart = Date.now();
  await post.jobs.enqueue(sid, "conform");
  await post.idle();
  const conformSec = (Date.now() - conformStart) / 1000;
  const runs: Record<string, unknown>[] = [];
  for (let run = 0; run < repeat; run += 1) {
    const started = Date.now();
    const job = await post.jobs.enqueue(sid, "transcribe", { lang: session.lang });
    let peakChildMb = 0;
    let peakChildProcs = 0;
    while (true) {
      const current = post.jobs.get(sid, job.id);
      if (!current || ["done", "failed", "canceled"].includes(current.status)) break;
      const sample = await treePeakMb(process.pid);
      peakChildMb = Math.max(peakChildMb, sample.mb);
      peakChildProcs = Math.max(peakChildProcs, sample.procs);
      await sleep(250);
    }
    const wallSec = (Date.now() - started) / 1000;
    const finished = post.jobs.get(sid, job.id);
    const transcript = finished?.status === "done" ? (JSON.parse(await readFile(path.join(dir, "post", sid, "transcript.json"), "utf8").catch(() => "null")) as TranscriptFile | null) : null;
    const perSpeaker: Record<string, string> = {};
    for (const speaker of transcript?.speakers ?? []) perSpeaker[speaker.name] = transcript?.words.filter((word) => word.pid === speaker.pid).map((word) => word.t).join(" ") ?? "";
    runs.push({
      status: finished?.status,
      error: finished?.error,
      conformSec,
      wallSec,
      engineWallSec: transcript?.stats.engineWallSec ?? null,
      peakChildMb: Math.round(peakChildMb),
      peakChildProcs,
      words: transcript?.words.length,
      bleedDropped: transcript?.bleedDropped,
      duplicateRate: transcript ? duplicateRate(transcript.words) : null,
      stats: transcript?.stats,
      perSpeaker,
      wordsPerSource: Object.fromEntries((transcript?.speakers ?? []).map((speaker) => [speaker.name, transcript?.words.filter((word) => word.pid === speaker.pid).length])),
    });
  }
  const numbers = (key: string): number[] => runs.map((entry) => entry[key]).filter((value): value is number => typeof value === "number");
  result[session.name] = {
    ...runs[runs.length - 1],
    runs: runs.map((entry) => ({ wallSec: entry.wallSec, engineWallSec: entry.engineWallSec, conformSec: entry.conformSec, peakChildMb: entry.peakChildMb, peakChildProcs: entry.peakChildProcs, words: entry.words })),
    median: { wallSec: median(numbers("wallSec")), engineWallSec: median(numbers("engineWallSec")), conformSec: median(numbers("conformSec")), peakChildMb: median(numbers("peakChildMb")) },
  };
}
await writeFile(path.join(dir, `result-${resultName}.json`), JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, (key, value) => (key === "perSpeaker" ? undefined : value), 1));
await post.close();
