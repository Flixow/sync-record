/**
 * The icons of the conversation stage: inline SVG drawn with strokes, 24 x 24, in the colour of the text around them. They are
 * decoration: the button that holds one carries the accessible name (`aria-label` and `title`), so each icon is hidden from readers.
 */

const NS = "http://www.w3.org/2000/svg";

/** One shape of an icon: a path (`d`), a rectangle or a circle, as the attributes of the SVG element. */
type Shape = { tag: "path" | "rect" | "circle"; attrs: Record<string, string> };

const path = (d: string): Shape => ({ tag: "path", attrs: { d } });
const rect = (x: number, y: number, width: number, height: number, rx = 1.5): Shape => ({
  tag: "rect",
  attrs: { x: String(x), y: String(y), width: String(width), height: String(height), rx: String(rx) },
});
const circle = (cx: number, cy: number, r: number): Shape => ({ tag: "circle", attrs: { cx: String(cx), cy: String(cy), r: String(r) } });

const SLASH = path("M4 4l16 16");

const SHAPES = {
  mic: [rect(9, 3, 6, 11, 3), path("M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6")],
  micOff: [rect(9, 3, 6, 11, 3), path("M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"), SLASH],
  camera: [rect(3, 6, 13, 12, 2), path("M16 10.5l5-3v9l-5-3z")],
  cameraOff: [rect(3, 6, 13, 12, 2), path("M16 10.5l5-3v9l-5-3z"), SLASH],
  present: [rect(3, 4, 18, 12, 2), path("M8 20h8M12 16v4M9.5 10.5L12 8l2.5 2.5M12 8v5")],
  leave: [path("M3 14.5c5-4.5 13-4.5 18 0l-2 3-3.2-1.6v-2.3c-2-.6-5.6-.6-7.6 0v2.3L5 17.5z")],
  pin: [path("M9 3h6l-1 6 3 3H7l3-3z"), path("M12 12v9")],
  grid: [rect(3, 4, 8, 7), rect(13, 4, 8, 7), rect(3, 13, 8, 7), rect(13, 13, 8, 7)],
  spotlight: [rect(3, 4, 18, 11, 2), rect(4, 17.5, 4, 2.5, 0.8), rect(10, 17.5, 4, 2.5, 0.8), rect(16, 17.5, 4, 2.5, 0.8)],
  sidebar: [rect(3, 4, 12, 16, 2), rect(17, 4, 4, 7, 1), rect(17, 13, 4, 7, 1)],
  auto: [path("M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M18 6l-2.5 2.5M8.5 15.5L6 18")],
  volume: [path("M4 9.5h3.5L12 6v12l-4.5-3.5H4z"), path("M15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11")],
  more: [circle(5, 12, 1.4), circle(12, 12, 1.4), circle(19, 12, 1.4)],
  chevronUp: [path("M6 15l6-6 6 6")],
  people: [circle(9, 8, 3), path("M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"), circle(17, 9, 2.5), path("M16 14.2c2.9.3 5 2.6 5 5.8")],
  record: [circle(12, 12, 8), circle(12, 12, 3)],
  stop: [rect(6, 6, 12, 12, 2)],
  setup: [path("M4 7h9M17 7h3M4 17h3M11 17h9"), circle(15, 7, 2), circle(9, 17, 2)],
  info: [circle(12, 12, 9), path("M12 11v5M12 8v.01")],
  close: [path("M6 6l12 12M18 6L6 18")],
  studio: [rect(3, 4, 18, 13, 2), circle(12, 9.5, 2.2), path("M7.5 17c0-2.6 2-4 4.5-4s4.5 1.4 4.5 4M7 20.5h10")],
  check: [path("M5 12.5l4.5 4.5L19 7.5")],
  chevronDown: [path("M6 9l6 6 6-6")],
  headphones: [path("M4 15v-3a8 8 0 0 1 16 0v3"), rect(3.5, 14, 4, 6.5, 1.6), rect(16.5, 14, 4, 6.5, 1.6)],
  upload: [path("M12 15V4M7.5 8.5L12 4l4.5 4.5M5 16v3h14v-3")],
  warn: [path("M12 4l9 16H3z"), path("M12 10v4.5M12 17.2v.01")],
  link: [path("M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7L11.5 6.8"), path("M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5")],
} satisfies Record<string, Shape[]>;

export type IconName = keyof typeof SHAPES;

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "22");
  svg.setAttribute("height", "22");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("icon");
  for (const shape of SHAPES[name]) {
    const node = document.createElementNS(NS, shape.tag);
    for (const [key, value] of Object.entries(shape.attrs)) node.setAttribute(key, value);
    svg.append(node);
  }
  return svg;
}
