// The keyboard and placement rules of a context menu, apart from the DOM so they can be tested.

/** Index of the next enabled row from `from` in direction `step` (wrapping), or -1 when none is enabled. `from` -1 starts before the first row (step 1) or after the last (step -1). */
export function stepEnabled(enabled: boolean[], from: number, step: 1 | -1): number {
  const count = enabled.length;
  if (count === 0) return -1;
  let at = from < 0 ? (step === 1 ? -1 : count) : from;
  for (let tries = 0; tries < count; tries++) {
    at = (at + step + count) % count;
    if (enabled[at]) return at;
  }
  return -1;
}

/**
 * The row a typed prefix selects: rows starting with `typed` (case-insensitive) searched from the one after `from`, so the same
 * letter pressed again moves on to the next row with that letter. A prefix of several letters starts at `from` itself.
 */
export function typeAheadIndex(labels: string[], enabled: boolean[], from: number, typed: string): number {
  const needle = typed.toLowerCase();
  if (needle === "") return -1;
  const count = labels.length;
  const start = needle.length === 1 ? from + 1 : Math.max(0, from);
  for (let tries = 0; tries < count; tries++) {
    const at = (((start + tries) % count) + count) % count;
    if (enabled[at] && (labels[at] as string).toLowerCase().startsWith(needle)) return at;
  }
  return -1;
}

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

/** Where a menu of `size` goes when it is opened at `at`: where asked, moved back inside the viewport when it would overflow. */
export function clampToViewport(at: Point, size: Size, viewport: Size, margin = 4): Point {
  const x = at.x + size.width + margin > viewport.width ? Math.max(margin, viewport.width - size.width - margin) : at.x;
  const y = at.y + size.height + margin > viewport.height ? Math.max(margin, viewport.height - size.height - margin) : at.y;
  return { x, y };
}

/** Where a submenu goes next to its row: on the right, or on the left when there is no room; vertically aligned with the row and kept inside the viewport. */
export function submenuPosition(row: { left: number; right: number; top: number }, size: Size, viewport: Size, margin = 4): Point {
  const fitsRight = row.right + size.width + margin <= viewport.width;
  const x = fitsRight ? row.right : Math.max(margin, row.left - size.width);
  return { x, y: clampToViewport({ x, y: row.top }, size, viewport, margin).y };
}

/** Ctrl+click is the secondary click on macOS; anywhere else it is a plain click that extends a selection. */
export const isMacSecondaryClick = (event: { button: number; ctrlKey: boolean }, mac: boolean): boolean => mac && event.button === 0 && event.ctrlKey;
