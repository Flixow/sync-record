import { describe, expect, it } from "vitest";
import { roomScreen, type RoomScreenFacts } from "../../src/web/lib/room-screen.js";

const facts = (patch: Partial<RoomScreenFacts> = {}): RoomScreenFacts => ({ mode: "recorded", fatal: null, lock: "held", loaded: true, status: "active", ...patch });

describe("which screen the room shows", () => {
  it.each([
    ["a browser that can do nothing", { mode: "unsupported" as const }, "unsupported"],
    ["an invalid token wins over everything but support", { fatal: "invalid" as const, status: "removed" as const }, "fatal"],
    ["another tab holds the recording", { lock: "blocked" as const }, "locked"],
    ["the first answer is not in yet", { loaded: false }, "loading"],
    ["the recording lock is still being taken", { lock: "checking" as const }, "loading"],
    ["in the lobby", { status: "waiting" as const }, "lobby"],
    ["removed by the host", { status: "removed" as const }, "removed"],
    ["left", { status: "left" as const }, "left"],
    ["a device that is not recorded", { mode: "callOnly" as const }, "callOnly"],
    ["an ordinary participant", {}, "conversation"],
  ])("%s", (_name, patch, expected) => {
    expect(roomScreen(facts(patch))).toBe(expected);
  });

  it("a call-only device that was removed sees the removed screen, not the conversation", () => {
    expect(roomScreen(facts({ mode: "callOnly", status: "removed" }))).toBe("removed");
  });
});
