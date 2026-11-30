import { describe, expect, it } from "vitest";
import { buildSignalContext, DEFAULT_SIGNAL_WEIGHTS, EDGE_MS, pickDiverse, type SignalWeights } from "../../src/shared/clip-signals.js";
import { splitSentences, suggestClips, REASON_TEXT, type ClipSuggestion } from "../../src/shared/clips.js";
import { hookKinds, isHousekeeping, opensVague } from "../../src/shared/lexicon.js";
import type { TranscriptWord } from "../../src/shared/transcript.js";
import { script, SPEAKERS, type Line } from "../support/talk.js";

const { A, B } = SPEAKERS;

// Neutral talk: ten words per sentence from a small pool that has no hook, greeting or pronoun word, so no signal fires on it and
// every window of the same size scores the same (ties go to the earlier window). The pool is reused evenly, so no word stands out.
const SYLLABLES = ["ba", "ko", "li", "mu", "ta", "re", "so", "di", "fu", "ne", "pa", "gi"];
const POOL = SYLLABLES.flatMap((a) => SYLLABLES.map((b) => `${a}${b}no`));
const neutral = (index: number): string => `${Array.from({ length: 9 }, (_, k) => POOL[(index * 5 + k * 3) % POOL.length] as string).join(" ")}.`;
const neutralLines = (count: number): Line[] => Array.from({ length: count }, (_, index) => ({ pid: index % 2 === 0 ? A : B, text: neutral(index) }));
const withLine = (lines: Line[], at: number, text: string): Line[] => lines.map((line, index) => (index === at ? { ...line, text } : line));

/** Every weight off: what the neutral baseline does. */
const OFF: SignalWeights = { hook: 0, centrality: 0, reaction: 0, edge: 0, housekeeping: 0, vague: 0 };
/** Only one signal on, at its default weight. */
const only = (name: keyof SignalWeights): SignalWeights => ({ ...OFF, [name]: DEFAULT_SIGNAL_WEIGHTS[name] });
const SIZE = { minMs: 20_000, maxMs: 24_000 };

const startOfLine = (words: TranscriptWord[], line: number): number => {
  const sentences = splitSentences(words);
  return (sentences[line] as { s: number }).s;
};

describe("hook lexicon", () => {
  it("finds numbers, superlatives, contrasts, address and story openers in English", () => {
    expect(hookKinds("Ninety percent of startups fail.", "en")).toEqual(["number"]);
    expect(hookKinds("It is the biggest mistake I ever made.", "en")).toEqual(["superlative", "contrast"]);
    expect(hookKinds("Most people think that sleep is optional.", "en")).toEqual(["contrast"]);
    expect(hookKinds("The truth is that nobody checks.", "en")).toEqual(["contrast"]);
    expect(hookKinds("Imagine you could ship in a day.", "en")).toEqual(["address"]);
    expect(hookKinds("I remember the first outage like it was yesterday.", "en")).toEqual(["story"]);
    expect(hookKinds("We moved the cache next to the database.", "en")).toEqual([]);
  });

  it("finds them in Polish, including the naj- superlatives, and leaves ordinary words alone", () => {
    expect(hookKinds("Nikt wam tego nigdy nie powiedział.", "pl")).toEqual(["contrast", "address"]);
    expect(hookKinds("To jest najlepszy sposób na 20 procent więcej.", "pl")).toEqual(["number", "superlative"]);
    expect(hookKinds("Kiedyś pracowałem w banku.", "pl")).toEqual(["story"]);
    expect(hookKinds("Najpierw zrobimy listę.", "pl")).toEqual([]);
    expect(hookKinds("Przenieśliśmy pamięć podręczną obok bazy.", "pl")).toEqual([]);
  });

  it("reads only the opening of the sentence", () => {
    expect(hookKinds(`${"word ".repeat(20)}nobody never`, "en")).toEqual([]);
  });
});

describe("greeting and vague-opening lexicon", () => {
  it("recognises greetings, sign-offs and sponsor reads in both languages", () => {
    expect(isHousekeeping("Hello everyone and welcome back to the show.")).toBe(true);
    expect(isHousekeeping("Don't forget to subscribe.")).toBe(true);
    expect(isHousekeeping("Cześć, witajcie w nowym odcinku.")).toBe(true);
    expect(isHousekeeping("We moved the cache next to the database.")).toBe(false);
  });

  it("flags a pronoun or demonstrative in the first three words, a small price for false positives like 'To jest'", () => {
    expect(opensVague("That is why the queue slowed down.", "en")).toBe(true);
    expect(opensVague("She said it again.", "en")).toBe(true);
    expect(opensVague("On to zrobił wczoraj.", "pl")).toBe(true);
    expect(opensVague("To jest nasz plan.", "pl")).toBe(true);
    expect(opensVague("The queue slowed down because of that.", "en")).toBe(false);
  });
});

describe("hook signal", () => {
  const lines = withLine(neutralLines(40), 25, "Nobody ever told you that ninety percent of this is wrong.");
  const { words, endMs } = script(lines);

  it("lifts the window that opens on a hook, and does nothing at weight 0", () => {
    const [on] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: only("hook") });
    const [off] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: OFF });
    expect(on?.s).toBe(startOfLine(words, 25));
    expect(on?.reasons).toContain("hook");
    expect(off?.s).toBe(startOfLine(words, 0));
    expect(off?.reasons).not.toContain("hook");
  });

  it("is a bonus, never a gate: a recording without any hook still gets clips", () => {
    const plain = script(neutralLines(40));
    expect(suggestClips({ words: plain.words, durationMs: plain.endMs, ...SIZE }, { weights: only("hook") }).length).toBeGreaterThan(0);
  });

  it("works for Polish", () => {
    const pl = script(withLine(neutralLines(40), 25, "Nikt ci nigdy nie powiedział, że 90 procent to błąd."));
    const [on] = suggestClips({ words: pl.words, durationMs: pl.endMs, limit: 1, ...SIZE }, { lang: "pl", weights: only("hook") });
    const [off] = suggestClips({ words: pl.words, durationMs: pl.endMs, limit: 1, ...SIZE }, { lang: "pl", weights: OFF });
    expect(on?.s).toBe(startOfLine(pl.words, 25));
    expect(off?.s).toBe(startOfLine(pl.words, 0));
  });
});

describe("topic centrality signal", () => {
  // Lines 22-29 talk about one subject over and over; the rest is evenly spread neutral talk.
  const subject = ["satellite", "antenna", "orbit", "signal"];
  const lines = neutralLines(48).map((line, index) => (index >= 22 && index < 30 ? { ...line, text: `The ${subject[index % 4]} and the ${subject[(index + 1) % 4]} of the ${subject[(index + 2) % 4]} keep the ${subject[(index + 3) % 4]} stable.` } : line));
  const { words, endMs } = script(lines);

  it("prefers the window dense in the episode's top keywords, and does nothing at weight 0", () => {
    const [on] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: only("centrality") });
    const [off] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: OFF });
    expect(on?.s).toBeGreaterThanOrEqual(startOfLine(words, 22));
    expect(on?.e).toBeLessThanOrEqual((words[words.length - 1] as TranscriptWord).e);
    expect(on?.reasons).toContain("central-topic");
    expect(off?.s).toBe(startOfLine(words, 0));
  });

  it("measures density per window", () => {
    const sentences = splitSentences(words);
    const context = buildSignalContext({ sentences, words, durationMs: endMs, lang: "en", trackOf: new Map() });
    expect(context.centrality(23, 26)).toBeGreaterThan(0.8);
    expect(context.centrality(2, 5)).toBeLessThan(0.3);
  });
});

describe("topic diversity", () => {
  // Two subjects of 40 lines each (about 2.5 minutes apiece). Two windows in the first subject open on a hook; none in the second.
  const first = ["satellite", "antenna", "orbit", "signal", "coverage", "receiver"];
  const second = ["pasta", "garlic", "butter", "kitchen", "pepper", "recipe"];
  const sentenceOf = (pool: string[], index: number): string => `The ${pool[index % 6]} and the ${pool[(index * 5 + 1) % 6]} of that ${pool[(index * 7 + 2) % 6]} keeps the ${pool[(index * 11 + 3) % 6]} steady.`;
  const lines: Line[] = Array.from({ length: 80 }, (_, index) => ({ pid: index % 2 === 0 ? A : B, text: sentenceOf(index < 40 ? first : second, index), gap: 700 }));
  lines[8] = { ...(lines[8] as Line), text: "Nobody ever told you this about the satellite and the antenna." };
  lines[30] = { ...(lines[30] as Line), text: "Nobody ever told you this about the orbit and the signal." };
  const { words, endMs } = script(lines);
  const boundary = startOfLine(words, 40);
  const weights = only("hook");

  it("without the pass the two hook windows of one subject take the first two places", () => {
    const top = suggestClips({ words, durationMs: endMs, limit: 2, minMs: 20_000, maxMs: 30_000 }, { weights, diversity: false });
    expect(top.every((clip) => (clip.s + clip.e) / 2 < boundary)).toBe(true);
  });

  it("with it the second place goes to the other subject, whose candidate is within the weak ratio", () => {
    const top = suggestClips({ words, durationMs: endMs, limit: 2, minMs: 20_000, maxMs: 30_000 }, { weights });
    expect(top).toHaveLength(2);
    const middle = (clip: ClipSuggestion): number => (clip.s + clip.e) / 2;
    expect(middle(top[0] as ClipSuggestion)).toBeLessThan(boundary);
    expect(middle(top[1] as ClipSuggestion)).toBeGreaterThanOrEqual(boundary);
  });

  it("pickDiverse keeps a second pick of a topic when no other topic is close enough to the best", () => {
    const candidates = [
      { s: 0, e: 10, score: 1, topic: 0 },
      { s: 20, e: 30, score: 0.9, topic: 0 },
      { s: 40, e: 50, score: 0.5, topic: 1 },
    ];
    expect(pickDiverse(candidates, 2, 0.2, 0.6).map((entry) => entry.pick.s)).toEqual([0, 20]);
    const close = [candidates[0], candidates[1], { s: 40, e: 50, score: 0.65, topic: 1 }] as typeof candidates;
    const picked = pickDiverse(close, 3, 0.2, 0.6);
    // the other topic goes first although its candidate scores lower; the repeat keeps its place behind it, with a score that does not outrank it
    expect(picked.map((entry) => entry.pick.s)).toEqual([0, 40, 20]);
    expect(picked.map((entry) => entry.demoted)).toEqual([false, false, true]);
    expect(picked[2]?.score).toBeCloseTo(0.65, 9);
  });
});

describe("intro and outro penalty", () => {
  const lines = neutralLines(180);
  const { words, endMs } = script(lines);

  it("moves the top clip out of the first and last three minutes, and does nothing at weight 0", () => {
    expect(endMs).toBeGreaterThan(600_000);
    const [on] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: only("edge") });
    const [off] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: OFF });
    expect(on?.s).toBeGreaterThanOrEqual(EDGE_MS);
    expect(on?.e).toBeLessThanOrEqual(endMs - EDGE_MS);
    expect(off?.s).toBeLessThan(EDGE_MS);
  });

  it("charges a partial overlap by its share and leaves a short episode alone", () => {
    const sentences = splitSentences(words);
    const long = buildSignalContext({ sentences, words, durationMs: endMs, lang: "en", trackOf: new Map() });
    expect(long.edge(0, 20_000)).toBe(1);
    expect(long.edge(EDGE_MS - 10_000, EDGE_MS + 10_000)).toBeCloseTo(0.5, 9);
    expect(long.edge(EDGE_MS + 1, endMs - EDGE_MS - 1)).toBe(0);
    const short = buildSignalContext({ sentences, words, durationMs: 300_000, lang: "en", trackOf: new Map() });
    expect(short.edge(0, 20_000)).toBe(0);
  });
});

describe("greeting and housekeeping penalty", () => {
  const lines = withLine(withLine(neutralLines(40), 0, "Hello everyone and welcome back to the show today."), 1, "Do not forget to subscribe before the talk starts.");
  const { words, endMs } = script(lines);

  it("keeps the window of greetings out of the top place, and does nothing at weight 0", () => {
    const [on] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: only("housekeeping") });
    const [off] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: OFF });
    expect(off?.s).toBe(startOfLine(words, 0));
    expect(on?.s).toBeGreaterThanOrEqual(startOfLine(words, 2));
  });
});

describe("self-containedness penalty", () => {
  const lines = withLine(withLine(neutralLines(40), 0, "That is why the queue slowed down last week."), 1, "She said so again and again in the room.");
  const { words, endMs } = script(lines);

  it("moves the top clip off a vague opening, and does nothing at weight 0", () => {
    const [on] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: only("vague") });
    const [off] = suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE }, { weights: OFF });
    expect(off?.s).toBe(startOfLine(words, 0));
    expect(on?.s).toBe(startOfLine(words, 2));
  });

  it("forgives a question, which stands on its own", () => {
    const question = script(withLine(neutralLines(10), 0, "Why is that happening to the queue today?"));
    const context = buildSignalContext({ sentences: splitSentences(question.words), words: question.words, durationMs: question.endMs, lang: "en", trackOf: new Map() });
    expect(context.vague(0)).toBe(false);
  });
});

describe("reaction peak signal", () => {
  const lines = neutralLines(48);
  const { words, endMs } = script(lines);
  const frames = Math.ceil(endMs / 20) + 10;
  // each speaker is at -22 dB while talking and at -55 dB otherwise; the other track picks up nothing of it
  const track = (pid: string): Int8Array => {
    const levels = new Int8Array(frames).fill(-55);
    for (const word of words) if (word.pid === pid) levels.fill(-22, Math.floor(word.s / 20), Math.ceil(word.e / 20));
    return levels;
  };
  const a = track(A);
  const b = track(B);
  // two 600 ms bursts on B's track while A talks (lines 24 and 28), louder than A there: a laugh
  for (const line of [24, 28]) {
    const at = startOfLine(words, line) + 500;
    b.fill(-17, Math.floor(at / 20), Math.floor((at + 600) / 20));
  }
  const levels = [
    { pid: A, levels: a },
    { pid: B, levels: b },
  ];

  it("lifts windows that hold the other speaker's reactions, and does nothing at weight 0", () => {
    const [on] = suggestClips({ words, levels, durationMs: endMs, limit: 1, ...SIZE }, { weights: only("reaction") });
    const [off] = suggestClips({ words, levels, durationMs: endMs, limit: 1, ...SIZE }, { weights: OFF });
    expect(on?.s).toBeLessThanOrEqual(startOfLine(words, 24));
    expect(on?.e).toBeGreaterThan(startOfLine(words, 28));
    expect(on?.reasons).toContain("reaction-peak");
    expect(off?.s).toBe(startOfLine(words, 0));
  });

  it("needs a second track and ignores a speaker's own loud speech", () => {
    const [alone] = suggestClips({ words, levels: [{ pid: A, levels: a }], durationMs: endMs, limit: 1, ...SIZE }, { weights: only("reaction") });
    expect(alone?.s).toBe(startOfLine(words, 0));
    const [plain] = suggestClips({ words, levels: [{ pid: A, levels: track(A) }, { pid: B, levels: track(B) }], durationMs: endMs, limit: 1, ...SIZE }, { weights: only("reaction") });
    expect(plain?.s).toBe(startOfLine(words, 0));
  });
});

describe("the signals together", () => {
  it("the score breakdown adds up to the score, and every reason has a text in both languages", () => {
    const lines = withLine(neutralLines(40), 25, "Nobody ever told you that ninety percent of this is wrong.");
    const { words, endMs } = script(lines);
    const clips = suggestClips({ words, durationMs: endMs, limit: 3, ...SIZE }, { explain: true });
    expect(clips.length).toBeGreaterThan(0);
    for (const clip of clips) {
      const sum = Object.entries(clip.signals ?? {}).reduce((total, [, value]) => total + value, 0);
      expect(sum).toBeCloseTo(clip.score, 2);
      for (const reason of clip.reasons) expect(REASON_TEXT[reason]?.pl.length).toBeGreaterThan(0);
    }
    expect(suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE })[0]?.signals).toBeUndefined();
  });

  it("with the default weights the hook window comes first", () => {
    const lines = withLine(neutralLines(40), 25, "Nobody ever told you that ninety percent of this is wrong.");
    const { words, endMs } = script(lines);
    expect(suggestClips({ words, durationMs: endMs, limit: 1, ...SIZE })[0]?.s).toBe(startOfLine(words, 25));
  });
});
