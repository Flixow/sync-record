import { describe, expect, it } from "vitest";
import { applyKeptTitles, chapterLines, keptDraftBlock, parseChapterLines } from "../../src/shared/model-results.js";
import { assembleDescription, DESCRIPTION_MAX_CHARS, refreshChapterBlock } from "../../src/shared/publish.js";

const chapter = (startMs: number, title: string) => ({ startMs, title });
const WRITTEN = [chapter(0, "Intro"), chapter(60_000, "Garden"), chapter(130_000, "Marathon")];
const describe_ = (chapters = WRITTEN, language: "en" | "pl" = "en") => assembleDescription({ summary: "A summary written by the model.", chapters, speakers: ["Anna", "Bartek"], language });

describe("the chapter block of a description follows the cut", () => {
  it("leaves a description whose chapters did not change as it is", () => {
    const text = describe_();
    expect(refreshChapterBlock(text, WRITTEN, WRITTEN.map((c) => ({ ...c })), "en")).toEqual({ status: "current", reason: null, description: text });
  });

  it("moves the times of an edit that moves chapters and touches nothing else", () => {
    const now = [chapter(0, "Intro"), chapter(35_000, "Garden"), chapter(100_000, "Marathon")];
    const result = refreshChapterBlock(describe_(), WRITTEN, now, "en");
    expect(result.status).toBe("updated");
    expect(result.description).toBe(describe_(now));
    expect(result.description).toContain("A summary written by the model.");
    expect(result.description).toContain("Speakers: Anna, Bartek");
    expect(result.description).not.toContain("01:00");
  });

  it("drops the line of a chapter an edit removed", () => {
    const now = [chapter(0, "Intro"), chapter(70_000, "Marathon")];
    const result = refreshChapterBlock(describe_(), WRITTEN, now, "en");
    expect(result.status).toBe("updated");
    expect(result.description).toBe(describe_(now));
    expect(result.description).not.toContain("Garden");
  });

  it("finds the block in a Polish description and keeps the Polish label", () => {
    const now = [chapter(0, "Wstęp"), chapter(40_000, "Ogród"), chapter(90_000, "Maraton")];
    const result = refreshChapterBlock(describe_(WRITTEN, "pl"), WRITTEN, now, "en");
    expect(result.description).toBe(describe_(now, "pl"));
  });

  it("uses the model's titles where they still fit and the rules' elsewhere (the chain the chapters step shows)", () => {
    const kept = [chapter(0, "Model intro"), chapter(60_000, "Model garden"), chapter(130_000, "Model marathon")];
    const current = [chapter(0, "rules 0"), chapter(60_000, "rules 60"), chapter(95_000, "rules 95")];
    const now = applyKeptTitles(current, kept).chapters;
    const result = refreshChapterBlock(describe_(kept), kept, now, "en");
    expect(result.description).toContain("00:00 Model intro");
    expect(result.description).toContain("01:00 Model garden");
    expect(result.description).toContain("01:35 rules 95");
    expect(result.description).not.toContain("Model marathon");
  });

  it("is blocked when the block was changed by hand, and gives the text back untouched", () => {
    const edited = describe_().replace("01:00 Garden", "01:00 My own title");
    const result = refreshChapterBlock(edited, WRITTEN, [chapter(0, "Intro"), chapter(30_000, "Garden"), chapter(90_000, "Marathon")], "en");
    expect(result).toEqual({ status: "blocked", reason: "changed", description: edited });
    // the block is gone altogether
    expect(refreshChapterBlock("Only prose.", WRITTEN, [chapter(0, "A"), chapter(70_000, "B")], "en").status).toBe("blocked");
    // the block is there twice: not safe to say which one
    const twice = `${describe_()}\n\n${assembleDescription({ summary: "", chapters: WRITTEN, speakers: [], language: "en" })}`;
    expect(refreshChapterBlock(twice, WRITTEN, [chapter(0, "A"), chapter(70_000, "B")], "en").status).toBe("blocked");
  });

  it("is blocked when the new block would not fit the 5000 characters", () => {
    const long = "w".repeat(DESCRIPTION_MAX_CHARS - 400);
    const text = assembleDescription({ summary: long, chapters: [chapter(0, "A"), chapter(60_000, "B")], speakers: [], language: "en" });
    const many = Array.from({ length: 40 }, (_, i) => chapter(i * 60_000, `Chapter number ${i}`));
    const result = refreshChapterBlock(text, [chapter(0, "A"), chapter(60_000, "B")], many, "en");
    expect(result).toMatchObject({ status: "blocked", reason: "too-long", description: text });
  });

  it("handles a draft written with no chapters: adds the block before the speakers line, or none if there are still none", () => {
    const bare = assembleDescription({ summary: "Prose.", chapters: [], speakers: ["Anna"], language: "en" });
    expect(refreshChapterBlock(bare, [], [], "en")).toMatchObject({ status: "current" });
    const now = [chapter(0, "A"), chapter(70_000, "B")];
    const result = refreshChapterBlock(bare, [], now, "en");
    expect(result.status).toBe("updated");
    expect(result.description).toBe(assembleDescription({ summary: "Prose.", chapters: now, speakers: ["Anna"], language: "en" }));
    // all chapters gone: the block goes with them
    expect(refreshChapterBlock(describe_(), WRITTEN, [], "en").description).toBe(assembleDescription({ summary: "A summary written by the model.", chapters: [], speakers: ["Anna", "Bartek"], language: "en" }));
    // a chapter paragraph that the draft says it does not have: somebody added it
    expect(refreshChapterBlock(describe_(), [], now, "en").status).toBe("blocked");
  });

  it("rebuilds a kept draft from the chapter lines the file keeps, and is blocked when they cannot be read", () => {
    const now = [chapter(0, "Intro"), chapter(45_000, "Garden")];
    const kept = { draft: { titles: ["t"], description: describe_(), tags: [] }, chapters: chapterLines(WRITTEN) };
    expect(parseChapterLines(kept.chapters)).toEqual(WRITTEN);
    expect(keptDraftBlock(kept, now, "en").description).toBe(describe_(now));
    // the file is not changed by reading
    expect(kept.draft.description).toBe(describe_());
    expect(keptDraftBlock({ ...kept, chapters: ["not a line"] }, now, "en")).toMatchObject({ status: "blocked", reason: "changed" });
  });
});
