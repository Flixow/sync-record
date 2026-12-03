// The effects of a rendered short (the `effects` parameter of the `render` job): a hook card, a transition at the joins of a
// compilation, a slow push-in, a progress bar and an end card. The caption preset "pop" is a caption style, chosen with `captions`.
// Pure functions over plain values; the ffmpeg graph is built in src/server/post/render-effects.ts.

/** How the excerpts of a compilation are joined. A hard cut is the default; the others overlap the end of one excerpt with the start of the next. */
export type JoinTransition = "cut" | "crossfade" | "slide";

export interface EndCard {
  /** The big line (the title of the short). */
  title: string;
  /** The small line under it ("the full episode ..."), in the language of the page that asked. */
  line: string;
}

export interface ShortEffects {
  /** The title or hook over the first HOOK_CARD_MS; null: none. */
  hook: string | null;
  transitions: JoinTransition;
  pushIn: boolean;
  progressBar: boolean;
  endCard: EndCard | null;
  /** How long the hook card stays, ms: one of `HOOK_CARD_CHOICES_MS`. */
  hookMs: number;
  /** A short fade in at the start and out at the end of the sound (and at the ends of each excerpt). */
  audioFade: boolean;
  /** The highlight colour (#RRGGBB) of the progress bar; null: white. The same colour reaches the highlighted caption word through `captions.highlight`. */
  accent: string | null;
}

export const NO_EFFECTS: ShortEffects = { hook: null, transitions: "cut", pushIn: false, progressBar: false, endCard: null, hookMs: 2000, audioFade: false, accent: null };

/** How long the hook card stays over the start of the short, by default. */
export const HOOK_CARD_MS = 2000;
/** The lengths the hook card may have, ms. */
export const HOOK_CARD_CHOICES_MS: readonly number[] = [2000, 3000, 4000];
/** Where the captions may sit (`captions.position` of a render; absent: as the caption style says). */
export const CAPTION_POSITIONS = ["top", "center", "bottom"] as const;
export type CaptionPosition = (typeof CAPTION_POSITIONS)[number];
/** The longest line of the end card, in characters. */
export const END_LINE_MAX = 48;

/** A colour as #RRGGBB, upper case; throws on anything else. */
export function parseColor(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) throw new Error(`invalid ${field}`);
  return value.toUpperCase();
}
/** The push-in zooms each excerpt from 1.00 to this. */
export const PUSH_IN_END = 1.06;
/** The end card is appended after the last excerpt. */
export const END_CARD_MS = 1500;
/** Nominal length of a join transition, ms. */
export const TRANSITION_MS: Record<Exclude<JoinTransition, "cut">, number> = { crossfade: 300, slide: 250 };
/** The progress bar's thickness in px at a 1080 px short edge. */
export const PROGRESS_BAR_PX = 10;

const MAX_TEXT = 120;

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > MAX_TEXT) throw new Error(`invalid effects.${field}`);
  return value.trim();
}

/** The effects of a request; absent means none. Throws on a value the render cannot honour (the API turns it into a 400). */
export function parseEffects(value: unknown): ShortEffects {
  if (value === undefined || value === null) return NO_EFFECTS;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid effects");
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!["hook", "transitions", "pushIn", "progressBar", "endCard", "hookMs", "audioFade", "accent"].includes(key)) throw new Error(`invalid effects.${key}`);
  const flag = (field: string): boolean => {
    const item = o[field];
    if (item === undefined || item === false) return false;
    if (item === true) return true;
    throw new Error(`invalid effects.${field}`);
  };
  const transitions = o.transitions ?? "cut";
  if (transitions !== "cut" && transitions !== "crossfade" && transitions !== "slide") throw new Error("invalid effects.transitions");
  let endCard: EndCard | null = null;
  if (o.endCard !== undefined && o.endCard !== false) {
    if (typeof o.endCard !== "object" || o.endCard === null) throw new Error("invalid effects.endCard");
    const card = o.endCard as Record<string, unknown>;
    endCard = { title: text(card.title, "endCard.title"), line: text(card.line, "endCard.line") };
  }
  return {
    hook: o.hook === undefined || o.hook === false || o.hook === null ? null : text(o.hook, "hook"),
    transitions,
    pushIn: flag("pushIn"),
    progressBar: flag("progressBar"),
    endCard,
    hookMs: hookMs(o.hookMs),
    audioFade: flag("audioFade"),
    accent: o.accent === undefined || o.accent === null ? null : parseColor(o.accent, "effects.accent"),
  };
}

function hookMs(value: unknown): number {
  if (value === undefined) return HOOK_CARD_MS;
  if (typeof value !== "number" || !HOOK_CARD_CHOICES_MS.includes(value)) throw new Error("invalid effects.hookMs");
  return value;
}

/**
 * Frames each join of a compilation overlaps by. The nominal length rounded to frames, at most a third of the shortest excerpt
 * so that two joins never meet; zero (a hard cut) for a single excerpt, for `cut`, and when the excerpts are too short for two frames.
 */
export function joinOverlapFrames(transition: JoinTransition, fps: number, segmentFrames: number[]): number {
  if (transition === "cut" || segmentFrames.length < 2) return 0;
  const nominal = Math.round((TRANSITION_MS[transition] / 1000) * fps);
  const room = Math.floor(Math.min(...segmentFrames) / 3);
  const frames = Math.min(nominal, room);
  return frames >= 2 ? frames : 0;
}

// ---- what is stored with a short ---------------------------------------------------------------------------------------
// The choices of a saved short (`ClipProject` in clips.json): the hook text (`ClipProject.hook`) and `ClipProject.style`. The preview,
// the render and any other code that renders a short read them through the functions below, so they cannot disagree.

/**
 * The longest hook text, in characters. The hook card is a box inside the safe area of a 9:16 short (864 px wide at 1080, three
 * lines of 54 px type); 70 characters of ordinary text fill two or three lines there, where the 90 the card itself can cut would
 * run past the third. A longer text is refused on save, so the card never shows an ellipsis for text the person typed.
 */
export const HOOK_TEXT_MAX = 70;

/** The effect choices and the caption preset of one saved short. */
export interface ShortStyle {
  /** The hook card over the first seconds; with it on, an empty hook text still means no card. */
  hookCard: boolean;
  /** The caption preset id (`pop`, `clean` ...) or "off"; null: the default (clean when the recording has a transcript, else off). */
  captions: string | null;
  transitions: JoinTransition;
  pushIn: boolean;
  progressBar: boolean;
  endCard: boolean;
  /** The small line of the end card; absent: the line the page offers ("the full episode in the description"). At most `END_LINE_MAX` characters. */
  endLine?: string;
  /** Where the captions sit; absent: as the caption style says. */
  captionPosition?: CaptionPosition;
  /** The highlight colour (#RRGGBB) of the caption word being spoken and of the progress bar; absent: the style's own. */
  accent?: string;
  /** How long the hook card stays, in seconds (2, 3 or 4); absent: 2. */
  hookSeconds?: 2 | 3 | 4;
  /** A short fade of the sound at the start and the end; absent: off. */
  audioFade?: boolean;
}

/** Only the hook card is on, as before the choices were stored. */
export const DEFAULT_SHORT_STYLE: ShortStyle = { hookCard: true, captions: null, transitions: "cut", pushIn: false, progressBar: false, endCard: false };

/** The stored style of a short, with the default for every choice that is not stored. Throws on a value that cannot be honoured (the API turns it into a 400). */
export function parseShortStyle(value: unknown): ShortStyle {
  if (value === undefined || value === null) return DEFAULT_SHORT_STYLE;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid style");
  const o = value as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!["hookCard", "captions", "transitions", "pushIn", "progressBar", "endCard", "endLine", "captionPosition", "accent", "hookSeconds", "audioFade"].includes(key)) throw new Error(`invalid style.${key}`);
  const flag = (field: "hookCard" | "pushIn" | "progressBar" | "endCard"): boolean => {
    const item = o[field];
    if (item === undefined) return DEFAULT_SHORT_STYLE[field];
    if (typeof item === "boolean") return item;
    throw new Error(`invalid style.${field}`);
  };
  const transitions = o.transitions ?? "cut";
  if (transitions !== "cut" && transitions !== "crossfade" && transitions !== "slide") throw new Error("invalid style.transitions");
  const captions = o.captions ?? null;
  if (captions !== null && (typeof captions !== "string" || !/^[a-z0-9-]{1,32}$/.test(captions))) throw new Error("invalid style.captions");
  const extra: Partial<ShortStyle> = {};
  if (o.endLine !== undefined) {
    if (typeof o.endLine !== "string" || o.endLine.length > END_LINE_MAX) throw new Error("invalid style.endLine");
    const line = o.endLine.replace(/\s+/g, " ").trim();
    if (line !== "") extra.endLine = line;
  }
  if (o.captionPosition !== undefined) {
    if (!(CAPTION_POSITIONS as readonly unknown[]).includes(o.captionPosition)) throw new Error("invalid style.captionPosition");
    extra.captionPosition = o.captionPosition as CaptionPosition;
  }
  if (o.accent !== undefined) extra.accent = parseColor(o.accent, "style.accent");
  if (o.hookSeconds !== undefined) {
    if (o.hookSeconds !== 2 && o.hookSeconds !== 3 && o.hookSeconds !== 4) throw new Error("invalid style.hookSeconds");
    extra.hookSeconds = o.hookSeconds;
  }
  if (o.audioFade !== undefined) {
    if (typeof o.audioFade !== "boolean") throw new Error("invalid style.audioFade");
    extra.audioFade = o.audioFade;
  }
  return { hookCard: flag("hookCard"), captions, transitions, pushIn: flag("pushIn"), progressBar: flag("progressBar"), endCard: flag("endCard"), ...extra };
}

/** A hook text as it is stored and drawn: spaces collapsed, at most `HOOK_TEXT_MAX` characters (cut at a word, with no ellipsis). */
export function cleanHookText(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim();
  if (flat.length <= HOOK_TEXT_MAX) return flat;
  return flat.slice(0, HOOK_TEXT_MAX).replace(/\s+\S*$/, "") || flat.slice(0, HOOK_TEXT_MAX);
}

interface StoredShort {
  name: string;
  hook?: string;
  style?: ShortStyle;
}

/** The hook text of a saved short: the stored one (an empty text is a choice: no hook card), the short's name for one saved before the field was editable. */
export const hookTextOf = (clip: StoredShort): string => cleanHookText(clip.hook ?? clip.name);

/** The style of a saved short, with the defaults filled in. */
export const styleOf = (clip: StoredShort): ShortStyle => clip.style ?? DEFAULT_SHORT_STYLE;

/** The `effects` parameter of the render job for a saved short: what the stored choices say, with the end card's small line from the caller (it is in the language of the page that orders the render). */
export function effectsOfShort(clip: StoredShort, endLine: string): ShortEffects {
  const style = styleOf(clip);
  const hook = hookTextOf(clip);
  return {
    hook: style.hookCard && hook !== "" ? hook : null,
    transitions: style.transitions,
    pushIn: style.pushIn,
    progressBar: style.progressBar,
    endCard: style.endCard ? { title: clip.name.trim().slice(0, 100) || " ", line: style.endLine ?? endLine } : null,
    hookMs: (style.hookSeconds ?? 2) * 1000,
    audioFade: style.audioFade === true,
    accent: style.accent ?? null,
  };
}
