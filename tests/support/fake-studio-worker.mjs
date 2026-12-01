// A stand-in for the studio renderer, speaking the worker protocol of src/server/post/studio-render.ts:
//   node fake-studio-worker.mjs check
//   node fake-studio-worker.mjs run <job directory>
// FAKE_STUDIO_MODE: ok (default) | check-fails | fail | invalid | die | hang | nofile.
// FAKE_STUDIO_COPY: a directory that receives a copy of the hand-off and the media, so a test can look at what the collector made.
// FAKE_STUDIO_PID: a file that receives the process id.
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [command, jobDir] = process.argv.slice(2);
const mode = process.env.FAKE_STUDIO_MODE ?? "ok";
if (process.env.FAKE_STUDIO_PID) writeFileSync(process.env.FAKE_STUDIO_PID, String(process.pid));

if (command === "check") process.exit(mode === "check-fails" ? 1 : 0);
if (command !== "run" || !jobDir) {
  console.error("usage: check | run <job directory>");
  process.exit(2);
}
const progress = (fraction, stage) => console.log(JSON.stringify({ progress: fraction, stage }));
const handoff = JSON.parse(readFileSync(path.join(jobDir, "handoff.json"), "utf8"));
if (process.env.FAKE_STUDIO_COPY) {
  mkdirSync(process.env.FAKE_STUDIO_COPY, { recursive: true });
  copyFileSync(path.join(jobDir, "handoff.json"), path.join(process.env.FAKE_STUDIO_COPY, "handoff.json"));
  cpSync(path.join(jobDir, "media"), path.join(process.env.FAKE_STUDIO_COPY, "media"), { recursive: true });
}
progress(0.1, "bundle");
console.log("some noise a real renderer prints");
if (mode === "invalid") {
  console.error("segments[0].media: file not found");
  process.exit(2);
}
if (mode === "fail") {
  console.error("Error: the browser crashed");
  process.exit(1);
}
if (mode === "die") process.kill(process.pid, "SIGKILL");
if (mode === "hang") setInterval(() => progress(0.2, "render"), 100);
else {
  progress(0.9, "render");
  if (mode !== "nofile") {
    mkdirSync(path.join(jobDir, "out"), { recursive: true });
    copyFileSync(path.join(jobDir, "media", handoff.segments[0].media), path.join(jobDir, "out", "short.mp4"));
  }
  progress(1, "done");
}
