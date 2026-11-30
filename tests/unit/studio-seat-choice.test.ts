import { describe, expect, it } from "vitest";
import { chooseStudioSeat } from "../../src/server/seats.js";
import { STUDIO_SEATS } from "../../src/shared/protocol.js";

describe("the studio seat a participant gets", () => {
  it("is the preferred seat when free, else the lowest free one (join order)", () => {
    expect(chooseStudioSeat([])).toBe(0);
    expect(chooseStudioSeat([0, 1])).toBe(2);
    expect(chooseStudioSeat([0, 2], 2)).toBe(1); // somebody else holds the preferred one
    expect(chooseStudioSeat([0, 1], 3)).toBe(3);
    expect(chooseStudioSeat([], 9)).toBe(0); // not a seat
    expect(chooseStudioSeat(Array.from({ length: STUDIO_SEATS }, (_, seat) => seat))).toBeNull();
  });
});
