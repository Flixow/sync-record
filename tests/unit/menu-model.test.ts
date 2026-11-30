import { describe, expect, it } from "vitest";
import { clampToViewport, isMacSecondaryClick, stepEnabled, submenuPosition, typeAheadIndex } from "../../src/web/lib/menu-model.js";

describe("menu keyboard model", () => {
  it("steps over disabled rows and wraps around", () => {
    const enabled = [true, false, true, true];
    expect(stepEnabled(enabled, 0, 1)).toBe(2);
    expect(stepEnabled(enabled, 3, 1)).toBe(0);
    expect(stepEnabled(enabled, 0, -1)).toBe(3);
    expect(stepEnabled(enabled, -1, 1)).toBe(0);
    expect(stepEnabled(enabled, -1, -1)).toBe(3);
    expect(stepEnabled([false, false], 0, 1)).toBe(-1);
    expect(stepEnabled([], -1, 1)).toBe(-1);
  });

  it("type-ahead moves to the next row with the letter, and a longer prefix stays on a matching row", () => {
    const labels = ["Split here", "Show source", "Reset", "Shortcuts"];
    const enabled = [true, true, true, true];
    expect(typeAheadIndex(labels, enabled, 0, "s")).toBe(1);
    expect(typeAheadIndex(labels, enabled, 1, "s")).toBe(3);
    expect(typeAheadIndex(labels, enabled, 3, "s")).toBe(0);
    expect(typeAheadIndex(labels, enabled, 1, "sh")).toBe(1);
    expect(typeAheadIndex(labels, enabled, 0, "sho")).toBe(1);
    expect(typeAheadIndex(labels, [true, false, true, true], 0, "sh")).toBe(3);
    expect(typeAheadIndex(labels, enabled, 0, "x")).toBe(-1);
    expect(typeAheadIndex(labels, enabled, 0, "")).toBe(-1);
  });

  it("keeps a menu inside the viewport", () => {
    const viewport = { width: 800, height: 600 };
    expect(clampToViewport({ x: 100, y: 100 }, { width: 200, height: 150 }, viewport)).toEqual({ x: 100, y: 100 });
    expect(clampToViewport({ x: 750, y: 580 }, { width: 200, height: 150 }, viewport)).toEqual({ x: 596, y: 446 });
    expect(clampToViewport({ x: 10, y: 10 }, { width: 2000, height: 2000 }, viewport)).toEqual({ x: 4, y: 4 });
  });

  it("opens a submenu to the right, or to the left when there is no room", () => {
    const viewport = { width: 800, height: 600 };
    expect(submenuPosition({ left: 100, right: 300, top: 50 }, { width: 180, height: 100 }, viewport)).toEqual({ x: 300, y: 50 });
    expect(submenuPosition({ left: 560, right: 780, top: 50 }, { width: 180, height: 100 }, viewport)).toEqual({ x: 380, y: 50 });
  });

  it("treats Ctrl+click as the secondary click on macOS only", () => {
    expect(isMacSecondaryClick({ button: 0, ctrlKey: true }, true)).toBe(true);
    expect(isMacSecondaryClick({ button: 0, ctrlKey: true }, false)).toBe(false);
    expect(isMacSecondaryClick({ button: 0, ctrlKey: false }, true)).toBe(false);
    expect(isMacSecondaryClick({ button: 2, ctrlKey: true }, true)).toBe(false);
  });
});
