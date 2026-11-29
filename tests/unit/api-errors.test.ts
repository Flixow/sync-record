import { describe, expect, it } from "vitest";
import { MAX_PARTICIPANTS } from "../../src/shared/protocol.js";
import { ApiError } from "../../src/web/lib/api.js";
import { describeCode, describeError } from "../../src/web/lib/api-errors.js";
import { en } from "../../src/web/i18n/en.js";

// The real translation with its placeholders filled: what the person reads.
const t = (key: keyof typeof en, params: Record<string, string | number> = {}): string => en[key].replace(/\{(\w+)\}/g, (_m, name: string) => String(params[name] ?? `{${name}}`));

describe("the sentences for the refusals of the join page and the room", () => {
  it.each([
    ["session_locked", {}, /locked this room/],
    ["session_full", {}, new RegExp(`${MAX_PARTICIPANTS} seats`)],
    ["join_limit", {}, /Too many people have already joined/],
    ["lobby_full", {}, /waiting to be let in/],
    ["rate_limited", { retryAfterSeconds: 42 }, /42 seconds/],
    ["rate_limited", {}, /60 seconds/],
    ["removed", {}, /removed you/],
    ["not_admitted", {}, /not let you in/],
    ["left", {}, /You left/],
  ])("%s %j", (code, body, expected) => {
    expect(describeCode(code, body, t)).toMatch(expected);
  });

  it("has no wording for a code the product does not know", () => {
    expect(describeCode("teapot", {}, t)).toBeNull();
  });
});

describe("any failure becomes something a person can read", () => {
  it("uses the wording of a known code", () => {
    expect(describeError(new ApiError(409, "session_full", { error: "session_full" }), t)).toMatch(/room is full/);
  });
  it("keeps the raw code of an unknown one so support can see it", () => {
    expect(describeError(new ApiError(500, "boom", { error: "boom" }), t)).toContain("boom");
  });
  it("keeps the message of a plain error", () => {
    expect(describeError(new Error("offline"), t)).toContain("offline");
  });
});
