// Input seeking of the render (S8): the graph and the arguments for a short at the end of an episode, one from the start, a compilation in windows,
// the shifted times (captions and hook stay on the program timeline), and the faster joins and options of a short (S10, S7). The graphs of a render
// that reads from the start are compared with what the code produced before the change (render-graphs-before.json).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { captionStyleById, layoutCaptions, toAss, withCaptionOverrides } from "../../src/shared/captions.js";
import { DEFAULT_SHORT_STYLE, effectsOfShort, NO_EFFECTS, parseEffects } from "../../src/shared/effects.js";
import { frameMs, type ProjectSource } from "../../src/shared/project.js";
import { wordsOnSegments } from "../../src/shared/segments.js";
import { videoTimelineFilter } from "../../src/server/post/conform.js";
import { audioProgramGraph, parseCaptionOverrides, PROGRAM_FADE_MS } from "../../src/server/post/render.js";
import { endCardGraph, programEffectsGraph, programFrames } from "../../src/server/post/render-effects.js";
import { layoutVideoGraph } from "../../src/server/post/render-layout.js";
import { audioInputArgs, isFullRead, MAX_VIDEO_DECODERS, planWindows, sourceSeek, videoInputArgs } from "../../src/server/post/render-windows.js";

const before = JSON.parse(readFileSync(new URL("./render-graphs-before.json", import.meta.url), "utf8")) as Record<string, { graph?: string; lines?: string[]; label?: string } | string[]>;
const FPS = 30;
const TOTAL = 450_000;
const camera = (id: string, offsetMs: number, rate: number): ProjectSource => ({ id, kind: "camera", participantId: id, participantName: id, segment: 1, sourceKey: id, offsetMs, mediaDurationSec: 450, rate, driftPpm: 0, driftApplied: false, driftNote: null, timelineDurationMs: TOTAL, hasAudio: false, hasVideo: true, width: 1920, height: 1080, audio: null, video: null }) as ProjectSource;
const anna = camera("anna", 0, 1);
const bartek = camera("bartek", 400, 1.00003);
const canvas = { width: 1080, height: 1920 };
const background = { kind: "blur", sigma: 40 } as const;
const frames = (a: number, b: number): string => `trim=start_frame=${a}:end_frame=${b}`;

describe("the windows of a render", () => {
  it("reads a short from the start of the episode whole, so its graph is the one of before", () => {
    expect(planWindows([{ s: 0, e: 45_000 }], FPS, 2)).toEqual([{ first: 0, count: 1, originMs: 0, endMs: 45_000 }]);
    expect(isFullRead(planWindows([{ s: 2000, e: 40_000 }], FPS, 2))).toBe(true);
    expect(isFullRead(planWindows([{ s: 395_000, e: 440_000 }], FPS, 2))).toBe(false);
  });

  it("opens a short from the end of the episode at its own start, on the frame grid", () => {
    const [window] = planWindows([{ s: 395_000, e: 440_000 }], FPS, 2);
    expect(window).toEqual({ first: 0, count: 1, originMs: 395_000, endMs: 440_000 });
    const odd = frameMs(FPS) * 12_003;
    const [shifted] = planWindows([{ s: odd, e: odd + 3000 }], FPS, 1);
    expect(((shifted as { originMs: number }).originMs / frameMs(FPS)) % 1).toBeCloseTo(0, 6);
  });

  it("puts the excerpts of a compilation that follow each other within the gap into one window and the others into windows of their own", () => {
    const kept = [{ s: 100_000, e: 115_000 }, { s: 120_000, e: 130_000 }, { s: 200_000, e: 210_000 }, { s: 211_000, e: 220_000 }, { s: 50_000, e: 60_000 }];
    const windows = planWindows(kept, FPS, 1);
    expect(windows.map((window) => [window.first, window.count, window.originMs, window.endMs])).toEqual([[0, 2, 100_000, 130_000], [2, 2, 200_000, 220_000], [4, 1, 50_000, 60_000]]);
  });

  it("keeps the number of decoders that are open at once bounded, merging the windows with the smallest gap", () => {
    const kept = Array.from({ length: 6 }, (_, i) => ({ s: 30_000 + i * 60_000, e: 40_000 + i * 60_000 }));
    expect(planWindows(kept, FPS, 1)).toHaveLength(6);
    const two = planWindows(kept, FPS, 2);
    expect(two.length * 2).toBeLessThanOrEqual(MAX_VIDEO_DECODERS);
    expect(two.reduce((sum, window) => sum + window.count, 0)).toBe(6);
    // merged windows are neighbours: each still starts where its first piece does
    expect(two.map((window) => window.first)).toEqual(two.map((_, i) => two.slice(0, i).reduce((sum, window) => sum + window.count, 0)));
    expect(planWindows(kept, FPS, 4)).toHaveLength(2);
    // too many windows for the cameras: the neighbours with the smallest gap merge first (15 s, then 60 s)
    const uneven = [{ s: 30_000, e: 40_000 }, { s: 100_000, e: 110_000 }, { s: 125_000, e: 135_000 }, { s: 300_000, e: 310_000 }];
    expect(planWindows(uneven, FPS, 3).map((window) => window.count)).toEqual([3, 1]);
  });

  it("opens a source where the window starts through its offset and drift, and leaves a late start as an offset", () => {
    expect(sourceSeek(anna, 395_000)).toEqual({ sourceSec: 395, offsetMs: 0 });
    const seek = sourceSeek(bartek, 395_000);
    expect(seek.offsetMs).toBe(0);
    // the frame at source time t plays at offset + t / rate: the window start is (origin - offset) * rate into the source
    expect(seek.sourceSec * 1000).toBeCloseTo((395_000 - 400) * 1.00003, 2);
    expect(sourceSeek(camera("late", 8000, 1), 5000)).toEqual({ sourceSec: 0, offsetMs: 3000 });
    expect(sourceSeek(bartek, 0)).toEqual({ sourceSec: 0, offsetMs: 400 });
  });

  it("gives every input -ss before -i, ends the read after the window, and keeps the frames of the key frame on for a camera", () => {
    const window = { first: 0, count: 1, originMs: 395_000, endMs: 440_000 };
    expect(videoInputArgs(anna, window)).toEqual(["-ss", "395.000000", "-noaccurate_seek", "-t", "47.000000"]);
    expect(audioInputArgs(window)).toEqual(["-ss", "395.000000", "-t", "45.500000"]);
    expect(videoInputArgs(anna, { ...window, originMs: 0 })).toEqual([]);
    expect(audioInputArgs({ ...window, originMs: 0 })).toEqual([]);
  });
});

describe("the conform of a seeked input", () => {
  it("is the conform of before when nothing is seeked", () => {
    expect([videoTimelineFilter(bartek, 30, []), videoTimelineFilter(bartek, 30, ["scale=-2:360"], true)]).toEqual(before.timeline);
    expect(videoTimelineFilter(bartek, 30, [], false, sourceSeek(bartek, 0))).toBe(videoTimelineFilter(bartek, 30, []));
  });

  it("counts the timestamps from the window start and holds the first frame slot at zero", () => {
    expect(videoTimelineFilter(anna, 30, [], false, sourceSeek(anna, 395_000))).toBe("setpts=PTS/1.000000000+0.000000/TB,fps=fps=30:start_time=0,setsar=1,format=yuv420p");
  });

  it("keeps the late start of a source that begins after the window as black frames in front of it", () => {
    const filter = videoTimelineFilter(camera("late", 8000, 1), 30, [], false, sourceSeek(camera("late", 8000, 1), 5000));
    expect(filter).toBe("setpts=(PTS-STARTPTS)/1.000000000+0.000000/TB,fps=30,tpad=start_duration=3.000000:color=black,setsar=1,format=yuv420p");
  });
});

describe("the audio graph of a seeked render", () => {
  const end = [{ s: 395_000, e: 440_000 }];
  const window = (first: number, count: number, originMs: number, labels: string[]) => ({ first, count, originMs, lines: [], labels });

  it("cuts a short from the end of the episode at the shifted time and decides the fades on the project time", () => {
    const { graph } = audioProgramGraph(2, end, TOTAL, undefined, undefined, 0, undefined, { windows: [window(0, 1, 395_000, ["[0:a]", "[1:a]"])] });
    expect(graph).toContain("[0:a][1:a]amix=inputs=2:normalize=0:duration=longest,alimiter=limit=0.95[mix]");
    expect(graph).toContain("[mix]atrim=start=0.000000:end=45.000000,asetpts=PTS-STARTPTS[cat]");
    // a single piece keeps its ends as they were: no fade, whichever the window
    expect(graph).not.toContain("afade");
  });

  it("fades the pieces of a cut inside the window at the joins, and not at the ends of the episode", () => {
    const kept = [{ s: 395_000, e: 410_000 }, { s: 411_000, e: TOTAL }];
    const { graph } = audioProgramGraph(1, kept, TOTAL, undefined, undefined, 0, undefined, { windows: [window(0, 2, 395_000, ["[0:a]"])] });
    expect(graph).toContain("[mix]asplit=2[s0][s1]");
    expect(graph).toContain("[s0]atrim=start=0.000000:end=15.000000,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.005000,afade=t=out:st=14.995000:d=0.005000[k0]");
    // the last piece reaches the end of the episode: no fade out; it is cut at 16 s of the window
    expect(graph).toContain("[s1]atrim=start=16.000000:end=55.000000,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.005000[k1]");
  });

  it("opens each window's tracks once and joins the windows in playing order", () => {
    const kept = [{ s: 100_000, e: 115_000 }, { s: 200_000, e: 210_000 }, { s: 211_000, e: 220_000 }, { s: 380_000, e: 395_000 }];
    const windows = [window(0, 1, 100_000, ["[0:a]", "[1:a]"]), window(1, 2, 200_000, ["[2:a]", "[3:a]"]), window(3, 1, 380_000, ["[4:a]", "[5:a]"])];
    const lines = audioProgramGraph(2, kept, TOTAL, undefined, undefined, 0, undefined, { windows }).graph.split(";\n");
    expect(lines).toContain("[2:a][3:a]amix=inputs=2:normalize=0:duration=longest,alimiter=limit=0.95[mix1]");
    expect(lines).toContain("[mix1]asplit=2[s1][s2]");
    expect(lines).toContain("[mix2]anull[s3]");
    expect(lines).toContain("[s2]atrim=start=11.000000:end=20.000000,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.005000,afade=t=out:st=8.995000:d=0.005000[k2]");
    expect(lines).toContain("[s3]atrim=start=0.000000:end=15.000000,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.005000,afade=t=out:st=14.995000:d=0.005000[k3]");
    expect(lines).toContain("[k0][k1][k2][k3]concat=n=4:v=0:a=1[cat]");
  });

  it("is the graph of before for a read from the start", () => {
    expect(audioProgramGraph(2, [{ s: 0, e: 45_000 }], TOTAL).graph).toBe((before.audioOne as unknown as { graph: string }).graph);
    expect(audioProgramGraph(2, [{ s: 20_000, e: 26_000 }, { s: 27_000, e: 30_000 }, { s: 2000, e: 5000 }], 40_000, undefined, undefined, 300, [2, 1]).graph).toBe((before.audioMid as unknown as { graph: string }).graph);
    expect(audioProgramGraph(1, [{ s: 0, e: 6000 }, { s: 8000, e: 40_000 }], 40_000).graph).toBe((before.audioFull as unknown as { graph: string }).graph);
  });

  it("fades the program in and out over the length of the program after the join (audioFade)", () => {
    const kept = [{ s: 20_000, e: 26_000 }, { s: 27_000, e: 30_000 }, { s: 2000, e: 5000 }];
    const plain = audioProgramGraph(1, kept, 40_000, undefined, undefined, 0, [2, 1]).graph;
    expect(plain).not.toContain("d=0.250000");
    const faded = audioProgramGraph(1, kept, 40_000, undefined, undefined, 0, [2, 1], { programFadeMs: PROGRAM_FADE_MS }).graph;
    expect(faded).toContain("[cat]afade=t=in:st=0:d=0.250000,afade=t=out:st=11.750000:d=0.250000,pan=stereo|c0=c0|c1=c0[stereo]");
    // with overlapping joins the program is shorter by one overlap per join
    const overlapped = audioProgramGraph(1, kept, 40_000, undefined, undefined, 300, [2, 1], { programFadeMs: 250 }).graph;
    expect(overlapped).toContain("afade=t=out:st=11.450000:d=0.250000,pan=");
    expect(audioProgramGraph(1, [{ s: 10_000, e: 20_000 }], 40_000, undefined, undefined, 0, undefined, { programFadeMs: 250 }).graph).toContain("[cat]afade=t=in:st=0:d=0.250000,afade=t=out:st=9.750000:d=0.250000,pan=");
  });
});

describe("the video graph of a seeked render", () => {
  const scenes = [{ s: 0, e: 15_000, layout: "solo" as const, sources: ["anna"] }];

  it("cuts a short from the end of the episode from an input opened at its start", () => {
    const window = { first: 0, count: 1, originMs: 395_000, endMs: 410_000 };
    const { graph } = layoutVideoGraph({ inputs: [{ source: anna, input: 2, window: 0 }], windows: [window], scenes, kept: [{ s: 395_000, e: 410_000 }], canvas, fps: FPS, totalMs: TOTAL, background });
    expect(graph).toContain("[2:v]setpts=PTS/1.000000000+0.000000/TB,fps=fps=30:start_time=0,setsar=1,format=yuv420p,tpad=stop_mode=add:stop_duration=17.000000:color=black[full_anna]");
    expect(graph).toContain(`[full_anna]${frames(0, 450)},setpts=PTS-STARTPTS[cut_anna]`);
    // the scenes are on the program timeline: not moved
    expect(graph).toContain(`[u_anna_0]${frames(0, 450)},setpts=PTS-STARTPTS`);
    expect(graph).not.toContain("395");
  });

  it("is the graph of before for a read from the start, with or without a window of origin zero", () => {
    const kept = [{ s: 0, e: 15_000 }, { s: 20_000, e: 30_000 }, { s: 31_000, e: 50_000 }];
    const three = { scenes: [{ s: 0, e: 20_000, layout: "solo" as const, sources: ["anna"] }, { s: 20_000, e: 45_000, layout: "grid" as const, sources: ["anna", "bartek"] }], kept, canvas, fps: FPS, totalMs: TOTAL, background };
    const cams = [anna, bartek].map((source, input) => ({ source, input }));
    expect(layoutVideoGraph({ inputs: cams, ...three }).graph).toBe((before.layoutThree as unknown as { graph: string }).graph);
    const start = layoutVideoGraph({ inputs: cams, scenes: [{ s: 0, e: 45_000, layout: "grid", sources: ["anna", "bartek"] }], kept: [{ s: 0, e: 45_000 }], canvas, fps: FPS, totalMs: TOTAL, background });
    expect(start.graph).toBe((before.layoutStart as unknown as { graph: string }).graph);
  });

  it("opens each camera once per window of a compilation, with conform and trim per piece, and concatenates in playing order", () => {
    const kept = [{ s: 100_000, e: 115_000 }, { s: 200_000, e: 210_000 }, { s: 211_000, e: 220_000 }, { s: 380_000, e: 395_000 }];
    const windows = planWindows(kept, FPS, 2);
    const inputs: { source: ProjectSource; input: number; window: number }[] = [];
    for (const source of [anna, bartek]) windows.forEach((_, window) => inputs.push({ source, input: inputs.length, window }));
    const lines = layoutVideoGraph({ inputs, windows, scenes: [{ s: 0, e: 50_000, layout: "grid", sources: ["anna", "bartek"] }], kept, canvas, fps: FPS, totalMs: TOTAL, background }).graph.split(";\n");
    expect(windows).toHaveLength(3);
    expect(lines.filter((line) => line.includes("start_time=0"))).toHaveLength(6);
    expect(lines).toContain("[1:v]setpts=PTS/1.000000000+0.000000/TB,fps=fps=30:start_time=0,setsar=1,format=yuv420p,tpad=stop_mode=add:stop_duration=22.000000:color=black[full_anna_w1]");
    expect(lines).toContain("[full_anna_w1]split=2[p_anna_1][p_anna_2]");
    expect(lines).toContain(`[p_anna_1]${frames(0, 300)},setpts=PTS-STARTPTS[q_anna_1]`);
    expect(lines).toContain(`[p_anna_2]${frames(330, 600)},setpts=PTS-STARTPTS[q_anna_2]`);
    expect(lines).toContain("[q_anna_0][q_anna_1][q_anna_2][q_anna_3]concat=n=4:v=1:a=0,setpts=N/(30*TB)[cut_anna]");
    // the drift of the second camera stays in its conform
    expect(lines.find((line) => line.startsWith("[3:v]"))).toContain("setpts=PTS/1.000030000");
  });

  it("reads a camera that a scene shows in the studio look whole, next to cameras read in windows", () => {
    const window = { first: 0, count: 1, originMs: 395_000, endMs: 410_000 };
    const { graph } = layoutVideoGraph({ inputs: [{ source: anna, input: 0 }, { source: bartek, input: 1, window: 0 }], windows: [window], scenes: [{ s: 0, e: 15_000, layout: "grid", sources: ["anna", "bartek"] }], kept: [{ s: 395_000, e: 410_000 }], canvas, fps: FPS, totalMs: TOTAL, background });
    expect(graph).toContain("[0:v]setpts=(PTS-STARTPTS)/1.000000000+0.000000/TB,fps=30,setsar=1,format=yuv420p,tpad=stop_mode=add:stop_duration=450.000000:color=black[full_anna]");
    expect(graph).toContain(`[full_anna]${frames(Math.round(395_000 / frameMs(FPS)), Math.round(410_000 / frameMs(FPS)))},setpts=PTS-STARTPTS[cut_anna]`);
    expect(graph).toContain("[1:v]setpts=PTS/1.000030000+0.000000/TB,fps=fps=30:start_time=0");
  });
});

describe("captions and the hook stay on the program timeline", () => {
  const words = [{ t: "late", s: 396_200, e: 396_600, src: "a", pid: "p" }, { t: "end", s: 438_000, e: 438_500, src: "a", pid: "p" }];
  const style = captionStyleById("clean");

  it("puts the words of a short from the end of the episode at their time in the short, whichever window the video is read from", () => {
    // a compilation lays the excerpts end to end: the second one starts where the first ends, on the output timeline
    const shown = wordsOnSegments(words, [{ s: 395_000, e: 410_000 }, { s: 436_000, e: 440_000 }]);
    expect(shown.map((word) => [word.s, word.e])).toEqual([[1200, 1600], [15_000 + 2000, 15_000 + 2500]]);
    // a short of one range: the cut-out part before it moves every word to the start
    const events = layoutCaptions(words, canvas, style as NonNullable<typeof style>, { removed: [{ s: 0, e: 395_000 }, { s: 440_000, e: TOTAL }] });
    expect(events[0]?.s).toBeGreaterThanOrEqual(1100);
    expect(events[0]?.s).toBeLessThan(1300);
  });

  it("shows the hook card as long as the short asks for, 2 s by default", () => {
    const s = style as NonNullable<typeof style>;
    const ass = (hookMs: number) => toAss([], canvas, s, { hook: { text: "Listen", startMs: 0, endMs: hookMs } });
    expect(ass(NO_EFFECTS.hookMs)).toContain("0:00:00.00,0:00:02.00");
    expect(ass(parseEffects({ hook: "Listen", hookMs: 4000 }).hookMs)).toContain("0:00:00.00,0:00:04.00");
  });

  it("overrides the position and the highlight colour of a caption style, and nothing else", () => {
    const pop = captionStyleById("pop") as NonNullable<ReturnType<typeof captionStyleById>>;
    const moved = withCaptionOverrides(pop, { position: "top", highlight: "#12ABEF" });
    expect(moved).toEqual({ ...pop, position: "top", highlight: "#12ABEF" });
    expect(withCaptionOverrides(pop, {})).toEqual(pop);
    expect(pop.position).not.toBe("top");
    const events = layoutCaptions([{ t: "word", s: 0, e: 1000, src: "a", pid: "p" }], canvas, moved, {});
    const assTop = toAss(events, canvas, moved, {});
    expect(assTop).toContain("\\an8");
    expect(assTop).toContain("\\1c&HEFAB12&");
  });

  it("refuses a position or a colour the render cannot honour", () => {
    expect(parseCaptionOverrides({ style: "pop", position: "center", highlight: "#abcdef" })).toEqual({ position: "center", highlight: "#ABCDEF" });
    expect(parseCaptionOverrides({ style: "pop" })).toEqual({});
    expect(parseCaptionOverrides(true)).toEqual({});
    expect(() => parseCaptionOverrides({ position: "middle" })).toThrow("invalid captions.position");
    expect(() => parseCaptionOverrides({ highlight: "red" })).toThrow("invalid captions.highlight");
  });
});

describe("the joins of a compilation (S10)", () => {
  const input = { label: "[v]", canvas, fps: FPS, pieceFrames: [450, 450, 450], overlapFrames: 9, transition: "crossfade" as const, pushIn: false, progressBar: false };

  it("runs xfade over the overlaps only: one short xfade per join, bodies concatenated", () => {
    const { lines, label } = programEffectsGraph(input);
    expect(label).toBe("[ef_join]");
    const xfades = lines.filter((line) => line.includes("xfade="));
    expect(xfades).toEqual(["[ef_t0][ef_h1]xfade=transition=fade:duration=0.300000:offset=0[ef_x1]", "[ef_t1][ef_h2]xfade=transition=fade:duration=0.300000:offset=0[ef_x2]"]);
    expect(lines).toContain(`[ef_sb0]${frames(0, 441)},setpts=PTS-STARTPTS[ef_b0]`);
    expect(lines).toContain(`[ef_st0]${frames(441, 450)},setpts=PTS-STARTPTS[ef_t0]`);
    expect(lines).toContain(`[ef_sh1]${frames(0, 9)},setpts=PTS-STARTPTS[ef_h1]`);
    expect(lines).toContain(`[ef_sb1]${frames(9, 441)},setpts=PTS-STARTPTS[ef_b1]`);
    expect(lines).toContain(`[ef_sb2]${frames(9, 450)},setpts=PTS-STARTPTS[ef_b2]`);
    expect(lines).toContain("[ef_b0][ef_x1][ef_b1][ef_x2][ef_b2]concat=n=5:v=1:a=0,setpts=N/(30*TB),format=yuv420p[ef_join]");
    // the bodies and one overlap per join add up to the frames of the program
    const bodies = lines.filter((line) => /^\[ef_sb\d\]trim/.test(line)).map((line) => /start_frame=(\d+):end_frame=(\d+)/.exec(line)).map((m) => Number(m?.[2]) - Number(m?.[1]));
    expect(bodies.reduce((sum, n) => sum + n, 0) + 2 * 9).toBe(programFrames(input.pieceFrames, 9));
    expect(programFrames(input.pieceFrames, 9)).toBe(1332);
  });

  it("splits only the neighbours that meet: a slide uses its own transition, the push-in still runs over the whole excerpt first", () => {
    const { lines } = programEffectsGraph({ ...input, transition: "slide", overlapFrames: 8, pieceFrames: [300, 300], pushIn: true });
    expect(lines.filter((line) => line.includes("xfade="))).toEqual(["[ef_t0][ef_h1]xfade=transition=slideleft:duration=0.266667:offset=0[ef_x1]"]);
    expect(lines.findIndex((line) => line.includes("eval=frame"))).toBeLessThan(lines.findIndex((line) => line.startsWith("[ef_q0]split=")));
    expect(lines.filter((line) => line.includes("scale=w="))).toHaveLength(2);
  });

  it("leaves a hard cut as it was", () => {
    const cut = programEffectsGraph({ label: "[v]", canvas, fps: FPS, pieceFrames: [450, 450], overlapFrames: 0, transition: "cut", pushIn: true, progressBar: true });
    expect(cut).toEqual(before.effectsCut);
  });
});

describe("the options of a short (S7)", () => {
  it("colours the progress bar with the accent, white without one", () => {
    const bar = (barColor?: string | null) => programEffectsGraph({ label: "[v]", canvas, fps: FPS, pieceFrames: [300], overlapFrames: 0, transition: "cut", pushIn: false, progressBar: true, ...(barColor === undefined ? {} : { barColor }) }).lines.find((line) => line.includes("[ef_bar]") && line.startsWith("color="));
    expect(bar()).toContain("color=c=0xFFFFFF:");
    expect(bar(null)).toContain("color=c=0xFFFFFF:");
    expect(bar("#12abef")).toContain("color=c=0x12ABEF:");
  });

  it("draws the end line a short chose on its end card, and the line of the page when it chose none", () => {
    const clip = { name: "Late tone", style: { ...DEFAULT_SHORT_STYLE, endCard: true, endLine: "Full talk on the channel" } };
    const effects = effectsOfShort(clip, "the full episode in the description");
    expect(effects.endCard).toEqual({ title: "Late tone", line: "Full talk on the channel" });
    expect(endCardGraph("[v]", effects.endCard as NonNullable<typeof effects.endCard>, canvas, FPS).lines.join("\n")).toContain("text='Full talk on the channel'");
    const page = effectsOfShort({ name: "Late tone", style: { ...DEFAULT_SHORT_STYLE, endCard: true } }, "the full episode in the description");
    expect(page.endCard?.line).toBe("the full episode in the description");
  });
});
