import { describe, expect, it } from "vitest";
import { mergeLive, NO_LIVE_WORDS, type LiveHeld } from "../../src/web/lib/live-words.js";

const word = (index: number): LiveHeld["words"][number] => ({ pid: "a", src: "a-mic", s: index * 100, e: index * 100 + 90, t: `w${index}` });
const words = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => word(from + index));

describe("mergeLive", () => {
  it("takes the first answer of a run whole", () => {
    const merged = mergeLive(NO_LIVE_WORDS, { run: "j1", from: 0, words: words(0, 3) });
    expect(merged.continued).toBe(true);
    expect(merged.held.run).toBe("j1");
    expect(merged.held.words).toHaveLength(3);
  });

  it("appends the words after the ones held", () => {
    const held: LiveHeld = { run: "j1", words: words(0, 3) };
    const merged = mergeLive(held, { run: "j1", from: 3, words: words(3, 5) });
    expect(merged.continued).toBe(true);
    expect(merged.held.words.map((item) => item.t)).toEqual(["w0", "w1", "w2", "w3", "w4"]);
    expect(held.words).toHaveLength(3);
  });

  it("keeps the same list when nothing new came", () => {
    const held: LiveHeld = { run: "j1", words: words(0, 3) };
    const merged = mergeLive(held, { run: "j1", from: 3, words: [] });
    expect(merged.held).toBe(held);
    expect(merged.continued).toBe(true);
  });

  it("starts over on another run that answers from 0", () => {
    const merged = mergeLive({ run: "j1", words: words(0, 4) }, { run: "j2", from: 0, words: words(0, 1) });
    expect(merged).toEqual({ held: { run: "j2", words: words(0, 1) }, continued: true });
  });

  it("drops the held words and asks again when another run answers past 0", () => {
    // the new run was asked for `since=4`: the server clamped it to its own total (2) and sent nothing
    const merged = mergeLive({ run: "j1", words: words(0, 4) }, { run: "j2", from: 2, words: [] });
    expect(merged.continued).toBe(false);
    expect(merged.held).toBe(NO_LIVE_WORDS);
  });

  it("does not append an answer that leaves a gap", () => {
    const merged = mergeLive({ run: "j1", words: words(0, 4) }, { run: "j1", from: 2, words: words(2, 6) });
    expect(merged.continued).toBe(false);
    expect(merged.held.words).toHaveLength(0);
  });

  it("takes a restart of the same run from 0 as the whole list", () => {
    const merged = mergeLive({ run: "j1", words: words(0, 4) }, { run: "j1", from: 0, words: words(0, 2) });
    expect(merged.held.words).toHaveLength(2);
  });
});
