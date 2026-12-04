import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const KEEP = 15;
/** Fewer measured renders than this and the estimate is used as it is. */
const MIN_SAMPLES = 3;

/**
 * How this server's renders compare with the estimate (`estimateRenderMs`): the median of measured time over estimated time of the
 * last renders. The estimate of a render is multiplied by it, so the times the page shows follow the machine. Kept in a small
 * file next to the projects; a missing or damaged file means "no measurements yet".
 */
export class Calibration {
  private samples: number[] = [];

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as { samples?: unknown };
      if (Array.isArray(parsed.samples)) this.samples = parsed.samples.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0).slice(-KEEP);
    } catch {
      this.samples = [];
    }
  }

  /** 1 until there are a few measurements, then the median ratio, kept between 0.25 and 8. */
  value(): number {
    if (this.samples.length < MIN_SAMPLES) return 1;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    const median = sorted.length % 2 === 1 ? (sorted[middle] as number) : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
    return Math.min(8, Math.max(0.25, median));
  }

  async add(ratio: number): Promise<void> {
    if (!(ratio > 0) || !Number.isFinite(ratio)) return;
    this.samples = [...this.samples, ratio].slice(-KEEP);
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp-${process.pid}`;
    await writeFile(temp, JSON.stringify({ samples: this.samples }));
    await rename(temp, this.file);
  }
}
