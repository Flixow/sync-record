// Prints what the product's rule picker proposes for the repository's transcripts, with the score breakdown of every proposal, and how
// long scoring takes. The picker is the product's own: `suggestClips` (limit DEFAULT_CLIP_LIMIT) then `pickAutomatic`, as
// src/server/post/shorts-proposals.ts runs them.
//
// The repository holds no recorded transcript: tests/support/talk.ts builds words from scripts of lines, tests/smoke/polish.flac is a
// recording for the ASR smoke test only, and the older version of this file read ASR bench projects from $TMPDIR that nobody committed.
// So the bench builds two synthetic 58-minute episodes here (English and Polish): two speakers, four topics, a greeting and a sign-off,
// questions and answers, hook sentences, a few story openers, laughter on the listener's track after the hook sentences, and a louder stretch.
// They are made to contain what the signals look for; a good ranking on them proves the wiring, not the quality on real speech.
//
//   npx tsx scripts/bench-clips.ts [--minutes 58] [--runs 5] [--lang en|pl]

import { REASON_TEXT, suggestClips, clipText, DEFAULT_CLIP_LIMIT, type ClipSuggestion } from "../src/shared/clips.js";
import { pickAutomatic } from "../src/shared/shorts-proposals.js";
import { LEVEL_FRAME_MS } from "../src/shared/project.js";
import type { TranscriptWord } from "../src/shared/transcript.js";
import { random, script, type Line } from "../tests/support/talk.js";

const arg = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
};
const minutes = Number(arg("minutes", "58"));
const runs = Number(arg("runs", "5"));
const only = arg("lang", "");

type Lang = "en" | "pl";
const A = "p1-anna";
const B = "p2-bartek";

interface Text {
  greeting: string[];
  signoff: string[];
  topics: string[][];
  body: (n: string[], pick: () => number) => string[];
  hook: (noun: string, percent: number) => string;
  story: (noun: string) => string;
  question: (a: string, b: string) => string;
  answer: (a: string, b: string) => string;
  reaction: string[];
}

const TEXT: Record<Lang, Text> = {
  en: {
    greeting: ["Hello everyone and welcome back to the show.", "Today we talk about how teams actually ship software."],
    signoff: ["That is all for today, thanks for watching.", "Do not forget to subscribe and see you next week."],
    topics: [
      ["satellite", "antenna", "orbit", "signal", "coverage", "receiver", "network", "latency"],
      ["pasta", "garlic", "butter", "kitchen", "pepper", "recipe", "oven", "sauce"],
      ["football", "referee", "stadium", "keeper", "penalty", "season", "defender", "transfer"],
      ["garden", "tomato", "compost", "harvest", "greenhouse", "seeds", "pruning", "soil"],
    ],
    body: (n, pick) => [
      `The ${n[Math.floor(pick() * n.length)]} and the ${n[Math.floor(pick() * n.length)]} of that ${n[Math.floor(pick() * n.length)]} keep the ${n[Math.floor(pick() * n.length)]} steady.`,
      `With the ${n[Math.floor(pick() * n.length)]} the ${n[Math.floor(pick() * n.length)]} holds all of the ${n[Math.floor(pick() * n.length)]} and the ${n[Math.floor(pick() * n.length)]}.`,
      `We moved the ${n[Math.floor(pick() * n.length)]} next to the ${n[Math.floor(pick() * n.length)]} and everything got calmer.`,
    ],
    hook: (noun, percent) => `Nobody ever told me that ${percent} percent of the ${noun} is a mistake.`,
    story: (noun) => `I remember the day the ${noun} stopped working in front of everybody.`,
    question: (a, b) => `Why does the ${a} matter so much for the ${b}?`,
    answer: (a, b) => `Because the ${a} depends on the ${b} and on nothing else we control.`,
    reaction: ["Yeah.", "Right."],
  },
  pl: {
    greeting: ["Cześć wszystkim i witajcie w nowym odcinku.", "Dzisiaj mówimy o tym, jak zespoły naprawdę wypuszczają oprogramowanie."],
    signoff: ["To już wszystko na dziś, dzięki za oglądanie.", "Zasubskrybuj kanał i do usłyszenia za tydzień."],
    topics: [
      ["satelita", "antena", "orbita", "sygnał", "zasięg", "odbiornik", "sieć", "opóźnienie"],
      ["makaron", "czosnek", "masło", "kuchnia", "pieprz", "przepis", "piekarnik", "sos"],
      ["piłka", "sędzia", "stadion", "bramkarz", "karny", "sezon", "obrońca", "transfer"],
      ["ogród", "pomidor", "kompost", "zbiór", "szklarnia", "nasiona", "przycinanie", "gleba"],
    ],
    body: (n, pick) => [
      `Każdy ${n[Math.floor(pick() * n.length)]} i każdy ${n[Math.floor(pick() * n.length)]} tego ${n[Math.floor(pick() * n.length)]} trzyma ${n[Math.floor(pick() * n.length)]} w ryzach.`,
      `Przy ${n[Math.floor(pick() * n.length)]} cały ${n[Math.floor(pick() * n.length)]} zależy od ${n[Math.floor(pick() * n.length)]} i od ${n[Math.floor(pick() * n.length)]}.`,
      `Przenieśliśmy ${n[Math.floor(pick() * n.length)]} obok ${n[Math.floor(pick() * n.length)]} i wszystko się uspokoiło.`,
    ],
    hook: (noun, percent) => `Nikt nigdy nie mówił, że ${percent} procent ${noun} to błąd.`,
    story: (noun) => `Pamiętam dzień, w którym ${noun} przestał działać na oczach wszystkich.`,
    question: (a, b) => `Dlaczego ${a} ma takie znaczenie dla ${b}?`,
    answer: (a, b) => `Bo ${a} zależy od ${b} i od niczego więcej, na co mamy wpływ.`,
    reaction: ["Tak.", "Jasne."],
  },
};

interface Episode {
  words: TranscriptWord[];
  levels: { pid: string; levels: Int8Array }[];
  durationMs: number;
  lang: Lang;
}

function episode(lang: Lang, totalMinutes: number, seed: number): Episode {
  const text = TEXT[lang];
  const next = random(seed);
  const lines: Line[] = [];
  const hookLines = new Set<number>();
  const loud: [number, number][] = [];
  text.greeting.forEach((line, index) => lines.push({ pid: index % 2 === 0 ? A : B, text: line, gap: 700 }));
  const bodyMs = totalMinutes * 60_000 - 2 * 60_000;
  const perTopic = bodyMs / text.topics.length;
  let elapsed = 0;
  const periodOf = (line: Line): number => (line.gap ?? 600) + line.text.split(/\s+/).length * (line.pace ?? 320);
  const clock = (): number => lines.reduce((sum, line) => sum + periodOf(line), 0);
  let sinceHook = 0;
  let sinceQuestion = 0;
  text.topics.forEach((nouns, topic) => {
    const end = (topic + 1) * perTopic;
    while (elapsed < end) {
      const speaker = lines.length % 2 === 0 ? A : B;
      const roll = next();
      const noun = (): string => nouns[Math.floor(next() * nouns.length)] as string;
      let line: Line;
      if (sinceQuestion > 28 && roll < 0.5) {
        lines.push({ pid: A, text: text.question(noun(), noun()), gap: 800 });
        line = { pid: B, text: text.answer(noun(), noun()), gap: 500 };
        sinceQuestion = 0;
      } else if (sinceHook > 40 && roll < 0.6) {
        line = { pid: speaker, text: text.hook(noun(), 50 + Math.floor(next() * 40)), gap: 900 };
        hookLines.add(lines.length);
        sinceHook = 0;
      } else if (roll < 0.04) {
        line = { pid: speaker, text: text.story(noun()), gap: 900 };
      } else if (roll < 0.1) {
        line = { pid: speaker === A ? B : A, text: text.reaction[Math.floor(next() * 2)] as string, gap: 400, pace: 420 };
      } else {
        line = { pid: speaker, text: text.body(nouns, next)[Math.floor(next() * 3)] as string, gap: 350 + Math.floor(next() * 900), pace: 260 + Math.floor(next() * 120) };
      }
      lines.push(line);
      sinceHook += 1;
      sinceQuestion += 1;
      elapsed = clock() - periodOf(lines[0] as Line) * text.greeting.length;
    }
    // a louder, livelier stretch in the middle of the second topic
    if (topic === 1) loud.push([clock() - perTopic * 0.5, clock() - perTopic * 0.42]);
  });
  text.signoff.forEach((line, index) => lines.push({ pid: index % 2 === 0 ? A : B, text: line, gap: 700 }));
  const built = script(lines);

  // levels: -55 dB when silent, -26 dB speaking (A) and -24 dB (B), -16 dB in the loud stretch; a 700 ms laugh on the listener's track in
  // the pause after each hook sentence
  const frames = Math.ceil(built.endMs / LEVEL_FRAME_MS) + 5;
  const tracks = new Map([A, B].map((pid) => [pid, new Int8Array(frames).fill(-55)]));
  for (const word of built.words) {
    const inLoud = loud.some(([from, to]) => word.s >= from && word.s <= to);
    (tracks.get(word.pid) as Int8Array).fill(inLoud ? -16 : word.pid === A ? -26 : -24, Math.floor(word.s / LEVEL_FRAME_MS), Math.ceil(word.e / LEVEL_FRAME_MS));
  }
  let cursor = 1000;
  lines.forEach((line, index) => {
    cursor += line.gap ?? 600;
    const length = line.text.split(/\s+/).length * (line.pace ?? 320);
    if (hookLines.has(index)) {
      const listener = tracks.get(line.pid === A ? B : A) as Int8Array;
      listener.fill(-15, Math.floor((cursor + length + 100) / LEVEL_FRAME_MS), Math.floor((cursor + length + 800) / LEVEL_FRAME_MS));
    }
    cursor += length;
  });
  return { words: built.words, levels: [...tracks].map(([pid, levels]) => ({ pid, levels })), durationMs: Math.round(built.endMs + 30_000), lang };
}

const mmss = (ms: number): string => `${String(Math.floor(ms / 60_000)).padStart(2, "0")}:${((ms % 60_000) / 1000).toFixed(1).padStart(4, "0")}`;
const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);

for (const lang of ["en", "pl"] as const) {
  if (only !== "" && only !== lang) continue;
  const data = episode(lang, minutes, lang === "en" ? 11 : 12);
  const input = { words: data.words, levels: data.levels, durationMs: data.durationMs, limit: DEFAULT_CLIP_LIMIT };
  const times: number[] = [];
  for (let run = 0; run < runs; run++) {
    const started = performance.now();
    suggestClips(input, { lang });
    times.push(performance.now() - started);
  }
  const ordered = sorted(times);
  const candidates = suggestClips(input, { lang, explain: true });
  const top = pickAutomatic(candidates);
  console.log(`\n=== ${lang}: synthetic ${minutes}-minute episode, ${data.words.length} words, ${data.levels.length} level tracks ===`);
  console.log(`suggestClips (limit ${DEFAULT_CLIP_LIMIT}) wall ms over ${runs} runs: min ${ordered[0]?.toFixed(0)}, median ${ordered[ordered.length >> 1]?.toFixed(0)}, max ${ordered[ordered.length - 1]?.toFixed(0)}`);
  console.log(`candidates: ${candidates.length}; pickAutomatic kept ${top.length}`);
  top.forEach((clip: ClipSuggestion, index) => {
    console.log(`\n#${index + 1}  ${mmss(clip.s)} - ${mmss(clip.e)} (${((clip.e - clip.s) / 1000).toFixed(1)} s)  score ${clip.score}`);
    console.log(`    title: ${clip.title}`);
    console.log(`    reasons: ${clip.reasons.map((reason) => `${reason} (${REASON_TEXT[reason]?.en ?? ""})`).join("; ")}`);
    const fired = Object.entries(clip.signals ?? {}).filter(([, value]) => Math.abs(value) >= 0.0005).map(([name, value]) => `${name} ${value >= 0 ? "+" : ""}${value.toFixed(3)}`);
    console.log(`    breakdown: ${fired.join(", ")}`);
    console.log(`    opens: ${clipText(data.words, { s: clip.s, e: Math.min(clip.e, clip.s + 9000) }).replace(/\n/g, " | ")}`);
  });
}
