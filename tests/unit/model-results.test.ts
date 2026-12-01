import { describe, expect, it } from "vitest";
import { applyKeptTitles, isStale, matchRanges, stalenessOf } from "../../src/shared/model-results.js";
import { estimateRun } from "../../src/shared/shorts-proposals.js";
import type { LlmSettings } from "../../src/server/post/llm.js";
import { modelPrice, promptOffer } from "../../src/server/post/model-offer.js";

const settings = (extra: Partial<LlmSettings>): LlmSettings => ({ url: "http://127.0.0.1:8080", model: "local-model", timeoutMs: 1000, provider: "openai-compatible", apiKey: null, ...extra });
const prompt = { system: "s".repeat(300), user: "u".repeat(2700), maxTokens: 160 };

describe("kept model results against the episode as it is", () => {
  it("puts the kept titles on the chapters that start where they did and leaves the rest to the rules", () => {
    const current = [{ startMs: 0, title: "rules 0" }, { startMs: 61_000, title: "rules 61" }, { startMs: 130_000, title: "rules 130" }];
    const kept = [{ startMs: 0, title: "model 0" }, { startMs: 70_000, title: "model 70" }, { startMs: 130_000, title: "model 130" }];
    const result = applyKeptTitles(current, kept);
    expect(result.chapters.map((chapter) => chapter.title)).toEqual(["model 0", "rules 61", "model 130"]);
    expect(result).toMatchObject({ fits: 2, added: 1 });
  });

  it("counts the stretches that still exist and those the answer never saw", () => {
    expect(matchRanges([[0, 20_000], [20_000, 50_000], [50_000, 80_000]], [[0, 20_000], [20_000, 45_000]])).toEqual({ fits: 1, added: 2 });
  });

  it("is stale for an edit, a new transcript, a changed basis or items that do not fit, and for nothing else", () => {
    const key = { transcript: "a", edlRev: 1 };
    expect(isStale(stalenessOf(key, key, { total: 3, fits: 3 }))).toBe(false);
    expect(isStale(stalenessOf(key, { ...key, edlRev: 2 }, { total: 3, fits: 3 }))).toBe(true);
    expect(isStale(stalenessOf(key, { ...key, transcript: "b" }, { total: 3, fits: 3 }))).toBe(true);
    expect(isStale(stalenessOf(key, key, { total: 3, fits: 2 }))).toBe(true);
    expect(isStale(stalenessOf(key, key, { total: 1, fits: 1, basisChanged: true }))).toBe(true);
  });
});

describe("the estimate of the four places is the shorts estimate", () => {
  it("uses the configured price, else the table, else shows tokens only", () => {
    const priced = settings({ priceInUsdPerMTok: 2, priceOutUsdPerMTok: 10 });
    const offer = promptOffer(priced, prompt, null);
    expect(offer.estimate).toEqual(estimateRun({ promptChars: 3000, maxOutputTokens: 160, price: { inUsdPerMTok: 2, outUsdPerMTok: 10 } }));
    expect(offer.estimate?.usdMax).toBeCloseTo((1000 * 2 + 160 * 10) / 1_000_000, 10);
    expect(modelPrice(settings({ provider: "anthropic", model: "claude-opus-5-5", url: null }))).toEqual({ inUsdPerMTok: 5, outUsdPerMTok: 25 });
    const unknown = promptOffer(settings({}), prompt, null);
    expect(unknown.estimate?.usdTypical).toBeNull();
    expect(unknown.estimate?.inputTokens).toBe(1000);
    expect(unknown.local).toBe(true);
  });

  it("adds the thinking headroom of provider anthropic to the ceiling and has no estimate without a prompt or a model", () => {
    const cloud = settings({ provider: "anthropic", model: "claude-opus-5-5", url: null, apiKey: "k" });
    expect(promptOffer(cloud, prompt, null).estimate?.maxOutputTokens).toBe(160 + 4096);
    expect(promptOffer(cloud, null, null).estimate).toBeNull();
    expect(promptOffer(null, prompt, null)).toMatchObject({ available: false, estimate: null });
    expect(promptOffer(cloud, prompt, { createdAtMs: 5, count: 2 }).replaces).toEqual({ createdAtMs: 5, count: 2 });
  });
});
