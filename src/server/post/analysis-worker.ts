// Worker thread: the per-sample pass over a conformed track that makes its waveform peaks and its level track (conform.ts `writeAnalysis`).
// The samples come in as messages of raw s16le PCM (`{ chunk }`), `{ end: true }` closes the stream and the worker answers with both arrays.

import { parentPort, workerData } from "node:worker_threads";
import { CONFORM_SAMPLE_RATE, LEVEL_FLOOR_DB, LEVEL_FRAME_MS, PEAKS_PER_SECOND } from "../../shared/project.js";
import { failureOf } from "./worker.js";

/** Frames of silence in front of the samples: the track starts this far into the project (peaks per 10 ms, levels per 20 ms). */
const { leadPeaks, leadLevels } = workerData as { leadPeaks: number; leadLevels: number };

const peakWindow = CONFORM_SAMPLE_RATE / PEAKS_PER_SECOND;
const levelWindow = (CONFORM_SAMPLE_RATE * LEVEL_FRAME_MS) / 1000;
const peaks: number[] = new Array<number>(leadPeaks).fill(0);
const levels: number[] = new Array<number>(leadLevels).fill(LEVEL_FLOOR_DB);
let carry: number | null = null;
let peak = 0;
let peakCount = 0;
let squares = 0;
let levelCount = 0;
const level = (): number => Math.max(LEVEL_FLOOR_DB, Math.min(0, Math.round(10 * Math.log10(squares / levelCount / 32768 ** 2 + 1e-12))));

const sample = (value: number): void => {
  const magnitude = Math.abs(value);
  if (magnitude > peak) peak = magnitude;
  squares += value * value;
  peakCount += 1;
  levelCount += 1;
  if (peakCount === peakWindow) {
    peaks.push(Math.min(255, Math.round((peak / 32768) * 255)));
    peak = 0;
    peakCount = 0;
  }
  if (levelCount === levelWindow) {
    levels.push(level());
    squares = 0;
    levelCount = 0;
  }
};

parentPort?.on("message", (message: { chunk?: ArrayBuffer; end?: true }) => {
  try {
    if (message.chunk) {
      const bytes = new Uint8Array(message.chunk);
      let offset = 0;
      // a chunk may end in the middle of a sample: its low byte waits for the next chunk
      if (carry !== null && bytes.length > 0) {
        sample(((((bytes[0] as number) << 8) | carry) << 16) >> 16);
        carry = null;
        offset = 1;
      }
      const view = new DataView(message.chunk);
      const whole = offset + ((bytes.length - offset) & ~1);
      for (; offset < whole; offset += 2) sample(view.getInt16(offset, true));
      if (offset < bytes.length) carry = bytes[offset] as number;
      return;
    }
    if (message.end) {
      if (peakCount > 0) peaks.push(Math.min(255, Math.round((peak / 32768) * 255)));
      if (levelCount > 0) levels.push(level());
      const result = { peaks: Uint8Array.from(peaks), levels: Int8Array.from(levels) };
      parentPort?.postMessage({ result }, [result.peaks.buffer, result.levels.buffer]);
    }
  } catch (error) {
    parentPort?.postMessage({ failed: true, ...failureOf(error) });
  }
});
