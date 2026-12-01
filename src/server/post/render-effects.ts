// The ffmpeg filters of the effects of a short (src/shared/effects.ts): the program split back into its excerpts for the push-in
// and the joins, the progress bar, and the end card appended after the last frame. Pure functions that return graph text.

import path from "node:path";
import { textUnits } from "../../shared/captions.js";
import { END_CARD_MS, PROGRESS_BAR_PX, PUSH_IN_END, type EndCard, type JoinTransition } from "../../shared/effects.js";
import type { Canvas } from "../../shared/safe-area.js";
import { escapePath, FONTS_DIR, plainText } from "./render-layout.js";

export interface ProgramEffectsInput {
  /** The label of the program picture (the layout graph's output). */
  label: string;
  canvas: Canvas;
  fps: number;
  /** Frames of each excerpt, in playing order; they sum to the frames of `label`. */
  pieceFrames: number[];
  /** Frames each join overlaps by (0: a hard cut). */
  overlapFrames: number;
  transition: JoinTransition;
  pushIn: boolean;
  progressBar: boolean;
}

/** Frames of the program after the joins overlap. */
export const programFrames = (pieceFrames: number[], overlapFrames: number): number => pieceFrames.reduce((sum, frames) => sum + frames, 0) - overlapFrames * Math.max(0, pieceFrames.length - 1);

const sec = (frames: number, fps: number): string => (frames / fps).toFixed(6);

const XFADE: Record<Exclude<JoinTransition, "cut">, string> = { crossfade: "fade", slide: "slideleft" };

/**
 * The program with a push-in on every excerpt, the joins between the excerpts (a hard cut, or an overlap of `overlapFrames`
 * frames: a crossfade or a slide) and the progress bar. Returns the graph lines and the label of the result; with nothing
 * to do it returns the input label unchanged.
 */
export function programEffectsGraph(input: ProgramEffectsInput): { lines: string[]; label: string } {
  const { fps, canvas, pieceFrames } = input;
  const lines: string[] = [];
  let label = input.label;
  const n = pieceFrames.length;
  if (input.pushIn || (input.overlapFrames > 0 && n > 1)) {
    lines.push(`${label}split=${n}${pieceFrames.map((_, i) => `[ef_p${i}]`).join("")}`);
    let start = 0;
    pieceFrames.forEach((frames, i) => {
      const chain = [`trim=start_frame=${start}:end_frame=${start + frames}`, "setpts=PTS-STARTPTS"];
      start += frames;
      if (input.pushIn) {
        // 1.00 to PUSH_IN_END over the excerpt, centred; the scaled picture is cropped back to the canvas
        const zoom = `(1+${(PUSH_IN_END - 1).toFixed(4)}*t/${(frames / fps).toFixed(6)})`;
        chain.push(`scale=w='trunc(${canvas.width}*${zoom}/2)*2':h='trunc(${canvas.height}*${zoom}/2)*2':eval=frame:flags=bicubic`, `crop=${canvas.width}:${canvas.height}`);
      }
      chain.push("setsar=1", "format=yuv420p");
      lines.push(`[ef_p${i}]${chain.join(",")}[ef_q${i}]`);
    });
    if (n === 1) {
      label = "[ef_q0]";
    } else if (input.overlapFrames === 0 || input.transition === "cut") {
      lines.push(`${pieceFrames.map((_, i) => `[ef_q${i}]`).join("")}concat=n=${n}:v=1:a=0,setpts=N/(${fps}*TB)[ef_join]`);
      label = "[ef_join]";
    } else {
      const kind = XFADE[input.transition];
      let running = pieceFrames[0] as number;
      let previous = "[ef_q0]";
      for (let i = 1; i < n; i++) {
        const out = `[ef_x${i}]`;
        lines.push(`${previous}[ef_q${i}]xfade=transition=${kind}:duration=${sec(input.overlapFrames, fps)}:offset=${sec(running - input.overlapFrames, fps)}${out}`);
        running += (pieceFrames[i] as number) - input.overlapFrames;
        previous = out;
      }
      lines.push(`${previous}setpts=N/(${fps}*TB),format=yuv420p[ef_join]`);
      label = "[ef_join]";
    }
  }
  if (input.progressBar) {
    const total = programFrames(pieceFrames, input.overlapFrames);
    const bar = Math.max(2, Math.round((PROGRESS_BAR_PX * Math.min(canvas.width, canvas.height)) / 1080 / 2) * 2);
    const length = (total / fps).toFixed(6);
    lines.push(`color=c=0xFFFFFF:s=${canvas.width}x${bar}:r=${fps}:d=${length},format=yuv420p[ef_bar]`);
    lines.push(`${label}[ef_bar]overlay=x='-w+w*t/${length}':y=${canvas.height - bar}:eval=frame:eof_action=pass,format=yuv420p[ef_prog]`);
    label = "[ef_prog]";
  }
  return { lines, label };
}

const CARD_BACKGROUND = "0x0b0d12";
const CARD_FONT = "NotoSans-Bold.ttf";
const CARD_REGULAR = "NotoSans-Regular.ttf";

/** The font size that lets `text` fill at most `share` of the canvas width, no bigger than `ideal`. */
function fitSize(text: string, bold: boolean, canvas: Canvas, ideal: number, share: number): number {
  const units = textUnits(text, bold) / 1000;
  return Math.max(12, Math.floor(Math.min(ideal, units > 0 ? (canvas.width * share) / units : ideal)));
}

/** The still card appended after the program: the title and a line under it on a plain background, END_CARD_MS long. */
export function endCardGraph(label: string, card: EndCard, canvas: Canvas, fps: number): { lines: string[]; label: string } {
  const scale = Math.min(canvas.width, canvas.height) / 1080;
  const title = plainText(card.title).slice(0, 48) || " ";
  const line = plainText(card.line).slice(0, 60) || " ";
  const titleSize = fitSize(title, true, canvas, 84 * scale, 0.8);
  const lineSize = fitSize(line, false, canvas, 48 * scale, 0.8);
  const bold = escapePath(path.join(FONTS_DIR, CARD_FONT));
  const regular = escapePath(path.join(FONTS_DIR, CARD_REGULAR));
  const frames = Math.round((END_CARD_MS / 1000) * fps);
  const lines = [
    `color=c=${CARD_BACKGROUND}:s=${canvas.width}x${canvas.height}:r=${fps}:d=${(frames / fps).toFixed(6)},setsar=1,drawtext=fontfile=${bold}:text='${title}':fontsize=${titleSize}:fontcolor=white:x=(w-text_w)/2:y=(h*0.45-text_h),drawtext=fontfile=${regular}:text='${line}':fontsize=${lineSize}:fontcolor=0xC7CCD6:x=(w-text_w)/2:y=(h*0.45+${Math.round(24 * scale)}),format=yuv420p[ef_card]`,
    `${label}setsar=1[ef_main]`,
    "[ef_main][ef_card]concat=n=2:v=1:a=0,setpts=N/(" + `${fps}*TB)[ef_end]`,
  ];
  return { lines, label: "[ef_end]" };
}
