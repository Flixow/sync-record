// Synthetic microphone level tracks of a conversation, deterministic from a seed: turns of random length, short interjections,
// overlapping speech and bleed of each voice on the other microphones. Used to pin the scene plan (planScenes) and to time it.

import { LEVEL_FRAME_MS } from "../../src/shared/project.js";

/** A small, fast, seeded generator (mulberry32). */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Level tracks (dBFS per 20 ms frame) of `speakers` people talking for `durationMs`: one speaker holds the floor for 0.3-25 s, the others
 * now and then say something short over it (an interjection) or talk at the same time; pauses between turns; every voice is heard 20-30 dB
 * quieter on the other microphones.
 */
export function conversationLevels(speakers: number, durationMs: number, seed: number): Int8Array[] {
  const random = seeded(seed);
  const frames = Math.ceil(durationMs / LEVEL_FRAME_MS);
  const speech = Array.from({ length: speakers }, () => new Float32Array(frames).fill(-200));
  const between = (low: number, high: number): number => low + random() * (high - low);
  const talk = (who: number, from: number, to: number, loud: number): void => {
    const track = speech[who] as Float32Array;
    for (let frame = Math.max(0, from); frame < Math.min(frames, to); frame++) {
      // syllables: speech is not a flat level, short dips between words
      const dip = random() < 0.15 ? between(-25, -10) : 0;
      track[frame] = Math.max(track[frame] as number, loud + between(-4, 4) + dip);
    }
  };
  let frame = 0;
  let current = 0;
  while (frame < frames) {
    const turn = Math.round(between(300, random() < 0.3 ? 25_000 : 6000) / LEVEL_FRAME_MS);
    talk(current, frame, frame + turn, between(-30, -18));
    // interjections and overlaps of the others during the turn
    for (let other = 0; other < speakers; other++) {
      if (other === current) continue;
      const count = Math.floor(random() * 3);
      for (let index = 0; index < count; index++) {
        const at = frame + Math.floor(random() * turn);
        const length = Math.round(between(random() < 0.6 ? 100 : 800, random() < 0.6 ? 500 : 3000) / LEVEL_FRAME_MS);
        talk(other, at, at + length, between(-32, -20));
      }
    }
    frame += turn + Math.round(between(0, random() < 0.2 ? 2500 : 600) / LEVEL_FRAME_MS);
    current = speakers === 1 ? 0 : (current + 1 + Math.floor(random() * (speakers - 1))) % speakers;
  }
  return speech.map((_, mic) => {
    const out = new Int8Array(frames);
    for (let index = 0; index < frames; index++) {
      let power = 10 ** (between(-64, -56) / 10);
      for (let voice = 0; voice < speakers; voice++) {
        const level = (speech[voice] as Float32Array)[index] as number;
        if (level < -150) continue;
        power += 10 ** ((voice === mic ? level : level - between(20, 30)) / 10);
      }
      out[index] = Math.max(-100, Math.min(0, Math.round(10 * Math.log10(power))));
    }
    return out;
  });
}
