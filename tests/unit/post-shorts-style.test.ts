// What is stored with a saved short: the hook text, the effect choices and the caption preset (`ClipProject.hook` and `.style` in
// clips.json). They are read back from the stored data by the preview, the render and any other server code through the helpers of
// src/shared/effects.ts; the hook text is limited so that its card fits the safe area of a 9:16 short.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hookCardLayout } from "../../src/shared/captions.js";
import { cleanHookText, DEFAULT_SHORT_STYLE, effectsOfShort, HOOK_TEXT_MAX, hookTextOf, parseShortStyle, styleOf } from "../../src/shared/effects.js";
import { insideRect, safeArea } from "../../src/shared/safe-area.js";
import { issueToken } from "../../src/server/tokens.js";
import { api, hasFfmpeg, SECRET, startServer, type TestServer } from "./helpers.js";
import { makeSyntheticSession } from "../support/synthetic.js";

const CANVAS = { width: 1080, height: 1920 };

describe("the hook text of a short", () => {
  it("is cut at a word to the limit, spaces collapsed, and an empty text stays empty", () => {
    expect(HOOK_TEXT_MAX).toBe(70);
    expect(cleanHookText("  A   hook \n with spaces ")).toBe("A hook with spaces");
    expect(cleanHookText("")).toBe("");
    const long = cleanHookText("Nobody on the team expected the migration to finish in one single night at all");
    expect(long.length).toBeLessThanOrEqual(HOOK_TEXT_MAX);
    expect(long.endsWith(" ")).toBe(false);
    expect("Nobody on the team expected the migration to finish in one single night at all".startsWith(long)).toBe(true);
  });

  it("fits the hook card inside the safe area of a 9:16 short at the limit, in three lines at most and with no ellipsis", () => {
    const samples = [
      "Nobody on the team expected the migration to finish in one night at all.",
      "Dlaczego migracja bazy danych skończyła się w jedną noc, a nie w tydzień?",
      "Co się stało z szóstym szefem działu wszystkich zespołów sprzedaży i obsługi",
      "WHY THE CACHE MOVED NEXT TO THE DATABASE AND THE LATENCY DROPPED A LOT",
    ].map(cleanHookText);
    for (const text of samples) {
      const card = hookCardLayout(text, CANVAS);
      expect(text.length, text).toBeLessThanOrEqual(HOOK_TEXT_MAX);
      expect(card.lines.length, text).toBeLessThanOrEqual(3);
      expect(card.lines.join(" "), text).toBe(text);
      expect(insideRect(card.rect, safeArea(CANVAS)), text).toBe(true);
    }
  });

  it("is the stored text for a short that has one, the name for one saved before the field existed", () => {
    expect(hookTextOf({ name: "The cache story", hook: "Nobody expected it." })).toBe("Nobody expected it.");
    expect(hookTextOf({ name: "The cache story", hook: "" })).toBe("");
    expect(hookTextOf({ name: "The cache story" })).toBe("The cache story");
  });
});

describe("the effect choices of a short", () => {
  it("default to the hook card alone, and are read back as they were stored", () => {
    expect(styleOf({ name: "x" })).toEqual(DEFAULT_SHORT_STYLE);
    expect(DEFAULT_SHORT_STYLE).toEqual({ hookCard: true, captions: null, transitions: "cut", pushIn: false, progressBar: false, endCard: false });
    const style = { hookCard: false, captions: "pop", transitions: "slide" as const, pushIn: true, progressBar: true, endCard: true };
    expect(parseShortStyle(style)).toEqual(style);
    expect(parseShortStyle({ pushIn: true })).toEqual({ ...DEFAULT_SHORT_STYLE, pushIn: true });
    for (const bad of ["x", [], { transitions: "wipe" }, { pushIn: "yes" }, { captions: "Not An Id" }, { unknown: true }]) expect(() => parseShortStyle(bad), JSON.stringify(bad)).toThrow();
  });

  it("make the effects of the render: the stored hook text (none when empty or switched off) and the stored choices", () => {
    const base = { name: "The cache story", hook: "Nobody expected it." };
    expect(effectsOfShort(base, "Full episode")).toEqual({ hook: "Nobody expected it.", transitions: "cut", pushIn: false, progressBar: false, endCard: null, hookMs: 2000, audioFade: false, accent: null });
    expect(effectsOfShort({ ...base, hook: "" }, "Full episode").hook).toBeNull();
    expect(effectsOfShort({ ...base, style: { ...DEFAULT_SHORT_STYLE, hookCard: false } }, "Full episode").hook).toBeNull();
    expect(effectsOfShort({ ...base, style: { ...DEFAULT_SHORT_STYLE, transitions: "crossfade", pushIn: true, progressBar: true, endCard: true } }, "Full episode")).toEqual({
      hook: "Nobody expected it.",
      transitions: "crossfade",
      pushIn: true,
      progressBar: true,
      endCard: { title: "The cache story", line: "Full episode" },
      hookMs: 2000,
      audioFade: false,
      accent: null,
    });
  });

  it("carries the new options of a short: its own end line, the hook for 3 s, the accent and the sound fade; refuses what the render cannot honour", () => {
    const base = { name: "The cache story", hook: "Nobody expected it." };
    const style = parseShortStyle({ endCard: true, endLine: "  Pełny   odcinek w opisie ", captionPosition: "top", accent: "#4ade80", hookSeconds: 3, audioFade: true });
    expect(style).toMatchObject({ endLine: "Pełny odcinek w opisie", captionPosition: "top", accent: "#4ADE80", hookSeconds: 3, audioFade: true });
    expect(effectsOfShort({ ...base, style }, "Full episode")).toMatchObject({ endCard: { title: "The cache story", line: "Pełny odcinek w opisie" }, hookMs: 3000, audioFade: true, accent: "#4ADE80" });
    expect(parseShortStyle({ endLine: "   " })).toEqual(DEFAULT_SHORT_STYLE);
    for (const bad of [{ hookSeconds: 5 }, { accent: "yellow" }, { captionPosition: "left" }, { endLine: "x".repeat(49) }, { audioFade: "yes" }]) expect(() => parseShortStyle(bad), JSON.stringify(bad)).toThrow();
  });
});

describe.runIf(hasFfmpeg())("the stored short, through the API", () => {
  const SID = "shorts-style-0001";
  let server: TestServer;
  let token: string;
  const url = (route: string) => `/api/sessions/${SID}/project${route}`;
  const clip = { id: "clip-one", s: 10_000, e: 30_000, preset: "vertical-1080p30", name: "First" };
  type Stored = { rev: number; clips: { id: string; hook?: string; style?: Record<string, unknown> }[] };
  const put = (baseRev: number, clips: unknown[]) => api(server, "PUT", url("/clips"), { token, json: { baseRev, clips } });
  const read = async () => (await api(server, "GET", url("/clips"), { token })).body as unknown as Stored;

  beforeAll(async () => {
    server = await startServer({ POST_MIN_FREE_GB: "0", POST_RETENTION: "keep-all" });
    await makeSyntheticSession({ sessionId: SID, storageDir: server.dir, durationSec: 40, eventsMs: [], cameraSize: "640x360", cameraFps: 30, participants: [{ name: "Anna", startOffsetMs: 0, audioPpm: 0, clientClockPpm: 0, camera: true }] });
    token = issueToken(SECRET, { sid: SID, role: "participant", pid: "p1-anna", host: true, exp: Date.now() + 3_600_000 });
    await api(server, "POST", url(""), { token });
    await api(server, "POST", url("/jobs"), { token, json: { kind: "conform" } });
    await server.app.post.idle();
  }, 180_000);

  afterAll(async () => {
    await server.close();
  });

  it("stores the hook text (an empty one too) and the effect choices with the short, and reads them back on a later request", async () => {
    const style = { hookCard: true, captions: "pop", transitions: "crossfade", pushIn: true, progressBar: false, endCard: true };
    expect((await put(0, [{ ...clip, hook: "  A   hook I wrote ", style }, { ...clip, id: "clip-two", name: "Second", hook: "" }])).status).toBe(200);
    const stored = await read();
    expect(stored.clips.map((item) => [item.id, item.hook])).toEqual([["clip-one", "A hook I wrote"], ["clip-two", ""]]);
    expect(stored.clips[0]?.style).toEqual(style);
    // the render, the preview and other server code take the effects from what is stored
    const one = stored.clips[0] as unknown as Parameters<typeof effectsOfShort>[0];
    expect(effectsOfShort(one, "Line")).toMatchObject({ hook: "A hook I wrote", transitions: "crossfade", pushIn: true, endCard: { line: "Line" } });
    expect(effectsOfShort(stored.clips[1] as unknown as Parameters<typeof effectsOfShort>[0], "Line").hook).toBeNull();
  });

  it("does not store the defaults, and refuses a hook text over the limit and a choice it cannot honour", async () => {
    const { rev } = await read();
    expect((await put(rev, [{ ...clip, hook: "x".repeat(HOOK_TEXT_MAX + 1) }])).status).toBe(400);
    expect((await put(rev, [{ ...clip, hook: "x".repeat(HOOK_TEXT_MAX) }])).status).toBe(200);
    for (const style of [{ transitions: "wipe" }, { pushIn: "yes" }, { captions: "no-such-preset" }, { unknown: true }, "x"]) {
      expect((await put(rev + 1, [{ ...clip, style }])).status, JSON.stringify(style)).toBe(400);
    }
    expect((await put(rev + 1, [{ ...clip, style: { ...DEFAULT_SHORT_STYLE } }])).status).toBe(200);
    expect((await read()).clips[0]?.style).toBeUndefined();
  });
});
