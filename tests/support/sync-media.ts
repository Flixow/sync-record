// ffmpeg side of the sync events of the studio pass: the camera clip with a flash and the microphone clip with a click at the same instants of a
// looped clip, and the reading of both events back from an export. The detection itself is in sync-events.ts.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { CLICK_SEC, EVENT_AT_SEC, FLASH_SEC, LOOP_SEC, type SyncOffset, clickOnsets, flashOnsets, pairEvents } from "./sync-events.js";

const quiet = ["-hide_banner", "-loglevel", "error", "-y"];

/**
 * A camera file (y4m, 1280 x 720, `rate` frames a second, LOOP_SEC long) from the first seconds of any person clip. With `flash` the whole picture is
 * brightened for FLASH_SEC from EVENT_AT_SEC of the loop, mildly, so that the person is still a person to the cut-out model and the flash shows in the
 * studio picture too. Chrome loops the file and holds its last frame one frame longer (measured: a 6 s file came round every 6 s plus one frame), so the file is one
 * frame short of LOOP_SEC and the flash comes again every LOOP_SEC, as the click of the microphone file does.
 */
export function makeSyncCamera(source: string, rate: number, dir: string, flash: boolean): string {
  const out = path.join(dir, `sync-camera-${rate}fps${flash ? "-flash" : ""}.y4m`);
  const filters = [`fps=${rate}`, "scale=1280:720"];
  if (flash) filters.push(`eq=brightness=0.3:enable='between(t,${EVENT_AT_SEC},${EVENT_AT_SEC + FLASH_SEC - 0.001})'`);
  filters.push("format=yuv420p");
  execFileSync("ffmpeg", [...quiet, "-i", source, "-t", String(LOOP_SEC - 1 / rate), "-vf", filters.join(","), "-r", String(rate), out]);
  return out;
}

/** A microphone file (wav, LOOP_SEC long, 48 kHz mono): a steady tone of speech level, and with `click` a short loud burst at EVENT_AT_SEC of the loop. */
export function makeSyncMic(dir: string, click: boolean): string {
  const out = path.join(dir, `sync-mic${click ? "-click" : ""}.wav`);
  const burst = click ? `+between(mod(t,${LOOP_SEC}),${EVENT_AT_SEC},${EVENT_AT_SEC + CLICK_SEC})*0.8*sin(2*PI*1000*t)` : "";
  execFileSync("ffmpeg", [...quiet, "-f", "lavfi", "-i", `aevalsrc=exprs='0.12*sin(2*PI*440*t)${burst}':s=48000:d=${LOOP_SEC}`, "-ac", "1", "-c:a", "pcm_s16le", out]);
  return out;
}

/** Per-frame mean brightness of a video, from ffmpeg's signalstats on a small copy. */
function brightness(file: string): { times: number[]; yavg: number[] } {
  const out = execFileSync("ffmpeg", ["-hide_banner", "-i", file, "-an", "-vf", "scale=192:-2,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-f", "null", "-"], {
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 256 * 1024 * 1024,
  }).toString();
  const times: number[] = [];
  const yavg: number[] = [];
  for (const line of out.split("\n")) {
    const time = /pts_time:([\d.]+)/.exec(line)?.[1];
    if (time !== undefined) times.push(Number(time));
    const value = /YAVG=([\d.]+)/.exec(line)?.[1];
    if (value !== undefined) yavg.push(Number(value));
  }
  return { times, yavg };
}

/** The sound of a file as mono float samples at `rate` Hz. */
function samplesOf(file: string, rate: number): Float32Array {
  const raw = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-f", "f32le", "-"], { maxBuffer: 512 * 1024 * 1024 });
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength - (raw.byteLength % 4)));
}

/** Where the flashes and the clicks of an export are, and the offset of each picture event against its sound event. */
export function measureSync(file: string): { flashes: number[]; clicks: number[]; pairs: SyncOffset[] } {
  const { times, yavg } = brightness(file);
  const flashes = flashOnsets(times, yavg);
  const clicks = clickOnsets(samplesOf(file, 16000), 16000);
  return { flashes, clicks, pairs: pairEvents(flashes, clicks) };
}

/** Where the flashes are in a recorded file (a camera or a studio file), seconds into the file. Used to tell which frames two recordings of one camera began with. */
export function fileFlashes(file: string): number[] {
  const { times, yavg } = brightness(file);
  return flashOnsets(times, yavg);
}
