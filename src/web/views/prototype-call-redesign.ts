// PROTOTYPE S-1127 (throwaway, branch proto/s1127-call-redesign, never merged): two directions of the call screen and the
// lobby, on the dev-only route /prototype/call-redesign, switchable with ?variant=A|B and ?state=lobby|call|panel|notices|
// notices-open|notices-rec. Mock people, painted cameras (canvas streams over the studio pictures), no network, no recording.
// ?shot=1 hides the switcher for screenshots; ?tile=white|black paints every camera one flat colour for the contrast check.
import { h } from "../lib/dom.js";
import { getLang, setLang, t, type Lang, type MessageKey } from "../i18n/index.js";
import { icon, type IconName } from "./icons.js";
import loftSeat from "../assets/studios/loft/2.webp";
import gallerySeat from "../assets/studios/gallery/1.webp";

type Variant = "A" | "B";
type State = "lobby" | "call" | "panel" | "notices" | "notices-open" | "notices-rec";
const VARIANTS: Variant[] = ["A", "B"];
const STATES: State[] = ["lobby", "call", "panel", "notices", "notices-open", "notices-rec"];
const VARIANT_NAME: Record<Variant, string> = { A: "Pulpit reżysera", B: "Pływające szkło" };
const SESSION = "f855256e";
const NS = "http://www.w3.org/2000/svg";

// Glyphs the app's icon set does not have, drawn in its stroke style.
const EXTRA: Record<string, string[]> = {
  headphones: ["M4 15v-3a8 8 0 0 1 16 0v3", "M4 15h3v5H5a1 1 0 0 1-1-1zM20 15h-3v5h2a1 1 0 0 0 1-1z"],
  link: ["M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1", "M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"],
  chevronDown: ["M6 9l6 6 6-6"],
  upload: ["M12 16V5M7.5 9.5L12 5l4.5 4.5", "M5 19h14"],
  sparkle: ["M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"],
  chat: ["M4 5h16v11H9l-5 4z"],
};

function glyph(name: string): SVGSVGElement {
  if (!(name in EXTRA)) return icon(name as IconName);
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
  svg.classList.add("icon");
  for (const d of EXTRA[name] ?? []) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

// ---------- painted cameras ----------

interface Look {
  bg: string;
  x: number;
  skin: string;
  shade: string;
  hair: string;
  shirt: string;
  longHair: boolean;
  beard: boolean;
}

const LOOKS: Record<"daniel" | "ola", Look> = {
  daniel: { bg: loftSeat, x: 0.5, skin: "#e2b49a", shade: "#c9967c", hair: "#5a3b26", shirt: "#1f2430", longHair: false, beard: true },
  ola: { bg: gallerySeat, x: 0.52, skin: "#efc6ad", shade: "#d6a68b", hair: "#2b1d16", shirt: "#3b5b8c", longHair: true, beard: false },
};

const images = new Map<string, HTMLImageElement>();
function picture(src: string): HTMLImageElement {
  let img = images.get(src);
  if (!img) {
    img = new Image();
    img.src = src;
    images.set(src, img);
  }
  return img;
}

function ellipse(ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number): void {
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  ctx.fill();
}

function paint(ctx: CanvasRenderingContext2D, look: Look, now: number, flat: string | null): void {
  const w = 1280;
  const hgt = 720;
  if (flat) {
    ctx.fillStyle = flat;
    ctx.fillRect(0, 0, w, hgt);
    return;
  }
  const img = picture(look.bg);
  if (img.complete && img.naturalWidth > 0) ctx.drawImage(img, 0, 0, w, hgt);
  else {
    ctx.fillStyle = "#2a2f3a";
    ctx.fillRect(0, 0, w, hgt);
  }
  const sway = Math.sin(now / 1500) * 7;
  const bob = Math.sin(now / 950) * 3;
  const cx = w * look.x + sway;
  ctx.save();
  ctx.shadowColor = "rgb(0 0 0 / 35%)";
  ctx.shadowBlur = 40;
  if (look.longHair) {
    ctx.fillStyle = look.hair;
    ctx.beginPath();
    ctx.moveTo(cx - 120, 560 + bob);
    ctx.bezierCurveTo(cx - 150, 330, cx - 120, 220 + bob, cx, 215 + bob);
    ctx.bezierCurveTo(cx + 120, 220 + bob, cx + 150, 330, cx + 120, 560 + bob);
    ctx.closePath();
    ctx.fill();
  }
  ctx.fillStyle = look.shirt;
  ctx.beginPath();
  ctx.moveTo(cx - 300, hgt);
  ctx.bezierCurveTo(cx - 290, 560, cx - 190, 505, cx, 500);
  ctx.bezierCurveTo(cx + 190, 505, cx + 290, 560, cx + 300, hgt);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
  ctx.fillStyle = look.shade;
  ctx.fillRect(cx - 40, 410 + bob, 80, 100);
  ctx.fillStyle = look.shade;
  ellipse(ctx, cx - 88, 358 + bob, 14, 24);
  ellipse(ctx, cx + 88, 358 + bob, 14, 24);
  if (!look.longHair) {
    ctx.fillStyle = look.hair;
    ellipse(ctx, cx, 322 + bob, 96, 112);
  }
  ctx.fillStyle = look.skin;
  ellipse(ctx, cx, 352 + bob, 86, 112);
  ctx.fillStyle = look.hair;
  ctx.beginPath();
  ctx.moveTo(cx - 90, 330 + bob);
  ctx.quadraticCurveTo(cx - 74, 232 + bob, cx, 234 + bob);
  ctx.quadraticCurveTo(cx + 80, 232 + bob, cx + 92, 330 + bob);
  ctx.quadraticCurveTo(cx + 62, 270 + bob, cx - 6, 282 + bob);
  ctx.quadraticCurveTo(cx - 60, 288 + bob, cx - 90, 330 + bob);
  ctx.fill();
  if (look.beard) {
    ctx.fillStyle = "rgb(92 58 36 / 82%)";
    ctx.beginPath();
    ctx.moveTo(cx - 84, 370 + bob);
    ctx.quadraticCurveTo(cx - 70, 470 + bob, cx, 470 + bob);
    ctx.quadraticCurveTo(cx + 70, 470 + bob, cx + 84, 370 + bob);
    ctx.quadraticCurveTo(cx, 400 + bob, cx - 84, 370 + bob);
    ctx.fill();
  } else {
    ctx.fillStyle = "rgb(232 120 110 / 20%)";
    ellipse(ctx, cx - 50, 392 + bob, 20, 12);
    ellipse(ctx, cx + 50, 392 + bob, 20, 12);
  }
  ctx.lineCap = "round";
  ctx.strokeStyle = look.hair;
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(cx - 54, 324 + bob);
  ctx.quadraticCurveTo(cx - 38, 315 + bob, cx - 20, 321 + bob);
  ctx.moveTo(cx + 20, 321 + bob);
  ctx.quadraticCurveTo(cx + 38, 315 + bob, cx + 54, 324 + bob);
  ctx.stroke();
  ctx.fillStyle = "#2a1d17";
  ellipse(ctx, cx - 36, 348 + bob, 7, 8);
  ellipse(ctx, cx + 36, 348 + bob, 7, 8);
  ctx.strokeStyle = look.shade;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(cx + 2, 356 + bob);
  ctx.quadraticCurveTo(cx + 12, 386 + bob, cx - 4, 392 + bob);
  ctx.stroke();
  ctx.strokeStyle = look.beard ? "#6b3f2c" : "#b4645a";
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(cx - 24, 420 + bob);
  ctx.quadraticCurveTo(cx, 434 + bob, cx + 24, 420 + bob);
  ctx.stroke();
  // a soft key light from the window side, and the lens vignette
  const light = ctx.createRadialGradient(w * 0.3, 120, 40, w * 0.3, 120, 900);
  light.addColorStop(0, "rgb(255 244 225 / 16%)");
  light.addColorStop(1, "rgb(255 244 225 / 0%)");
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, w, hgt);
  const vignette = ctx.createRadialGradient(w / 2, hgt / 2, hgt * 0.45, w / 2, hgt / 2, w * 0.72);
  vignette.addColorStop(0, "rgb(0 0 0 / 0%)");
  vignette.addColorStop(1, "rgb(0 0 0 / 32%)");
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, w, hgt);
}

const timers: number[] = [];
function camera(who: "daniel" | "ola", mirrored: boolean): HTMLVideoElement {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext("2d");
  const flat = new URLSearchParams(location.search).get("tile");
  const colour = flat === "white" ? "#ffffff" : flat === "black" ? "#000000" : null;
  const look = LOOKS[who];
  if (ctx) {
    paint(ctx, look, performance.now(), colour);
    timers.push(window.setInterval(() => paint(ctx, look, performance.now(), colour), 66));
  }
  const video = h("video", { class: `pcr-video${mirrored ? " is-mirrored" : ""}`, muted: true, autoplay: true, playsinline: true });
  video.muted = true;
  video.srcObject = canvas.captureStream(15);
  void video.play().catch(() => undefined);
  return video;
}

// ---------- shared bits (content, never layout) ----------

const people = {
  daniel: { name: "Daniel", initial: "D", you: true, host: true },
  ola: { name: "Ola Nowak", initial: "O", you: false, host: false },
};

function langSwitch(cls: string): HTMLElement {
  const button = (lang: Lang): HTMLButtonElement =>
    h("button", { type: "button", class: `pcr-lang-btn${getLang() === lang ? " is-on" : ""}`, "aria-pressed": String(getLang() === lang), onclick: () => setLang(lang) }, lang.toUpperCase());
  return h("div", { class: `pcr-lang ${cls}`, role: "group", "aria-label": t("lang.label") }, button("en"), button("pl"));
}

function brand(withName: boolean): HTMLElement {
  return h("span", { class: "pcr-brand" }, h("img", { src: "/logo.svg", alt: "", width: "20", height: "20" }), withName ? h("span", { class: "pcr-brand-name" }, t("brand.name")) : null);
}

function sessionChip(cls: string): HTMLElement {
  return h(
    "button",
    { type: "button", class: `pcr-session ${cls}`, "data-testid": "session-id", title: t("room.invite.copy"), "aria-label": `${t("room.session", { id: SESSION })}. ${t("room.invite.copy")}` },
    h("span", { class: "pcr-session-text" }, t("room.session", { id: SESSION })),
    glyph("link"),
  );
}

type TakeMode = "recording" | "idle" | "speech";

function takePill(mode: TakeMode, cls: string, withAction: boolean): HTMLElement {
  if (mode === "recording")
    return h(
      "div",
      { class: `pcr-take is-rec ${cls}`, role: "status", "data-testid": "rec-badge" },
      h("span", { class: "pcr-dot is-live" }),
      h("span", { class: "pcr-take-rec" }, t("rec.live")),
      h("span", { class: "pcr-take-time" }, "12:47"),
      h("span", { class: "pcr-take-sep", "aria-hidden": "true" }),
      h("span", { class: "pcr-take-num" }, t("proto.take.number", { number: 2 })),
    );
  if (mode === "speech")
    return h(
      "div",
      { class: `pcr-take is-speech ${cls}`, role: "status", "data-testid": "take-speech" },
      h("span", { class: "pcr-dot is-amber" }),
      h("span", {}, t("proto.take.speech")),
      withAction ? h("button", { type: "button", class: "pcr-take-cta" }, t("take.start")) : null,
    );
  return h("div", { class: `pcr-take is-idle ${cls}`, role: "status", "data-testid": "take-idle" }, h("span", { class: "pcr-dot is-hollow" }), h("span", {}, t("proto.take.idle")));
}

interface Notice {
  id: string;
  glyph: string;
  short: string;
  title: string;
  body: string;
  tone: "info" | "warn";
}

function notices(state: State): Notice[] {
  const echo: Notice = { id: "echo", glyph: "headphones", short: t("proto.lane.echo"), title: t("echo.note.title"), body: t("echo.note.body"), tone: "info" };
  if (state === "notices-rec") return [{ id: "upload", glyph: "upload", short: t("proto.lane.upload"), title: t("proto.lane.upload"), body: t("upload.trickle"), tone: "info" }, echo];
  if (state === "notices" || state === "notices-open") return [echo];
  return [];
}

/** One lane: the first notice as a chip, the rest folded into a counter; a press opens the list. Nothing ever stacks over the picture. */
function lane(items: Notice[], open: boolean, cls: string): HTMLElement | null {
  const first = items[0];
  if (!first) return null;
  const rest = items.length - 1;
  const chip = h(
    "button",
    { type: "button", class: `pcr-lane-chip is-${first.tone}`, "aria-expanded": String(open), "aria-label": `${t("proto.lane.all")}: ${items.map((n) => n.title).join(", ")}` },
    glyph(first.glyph),
    h("span", { class: "pcr-lane-text" }, first.short),
    rest > 0 ? h("span", { class: "pcr-lane-count" }, t("proto.lane.more", { count: rest })) : null,
    glyph("chevronDown"),
  );
  const list = open
    ? h(
        "div",
        { class: "pcr-lane-list", role: "list" },
        ...items.map((n) =>
          h(
            "div",
            { class: `pcr-lane-item is-${n.tone}`, role: "listitem" },
            h("span", { class: "pcr-lane-item-icon" }, glyph(n.glyph)),
            h("div", {}, h("strong", {}, n.title), h("p", {}, n.body)),
            h("button", { type: "button", class: "pcr-x", "aria-label": t("common.dismiss") }, icon("close")),
          ),
        ),
      )
    : null;
  return h("div", { class: `pcr-lane ${cls}`, role: "status", "aria-live": "polite" }, chip, list);
}

function nameChip(person: (typeof people)["daniel"], opts: { muted?: boolean; speaking?: boolean; level?: "quiet" | null } = {}): HTMLElement {
  return h(
    "div",
    { class: "pcr-name" },
    h("span", { class: `pcr-name-mic${opts.muted ? " is-off" : ""}${opts.speaking ? " is-speaking" : ""}` }, opts.speaking ? h("span", { class: "pcr-bars" }, h("i"), h("i"), h("i")) : glyph(opts.muted ? "micOff" : "mic")),
    h("span", { class: "pcr-name-text" }, person.name),
    person.you ? h("span", { class: "pcr-tag" }, t("call.tile.you")) : null,
    person.host ? h("span", { class: "pcr-tag" }, t("call.tile.host")) : null,
    opts.level === "quiet" ? h("span", { class: "pcr-tag is-warn" }, t("level.tag.quiet")) : null,
  );
}

function tile(who: "daniel" | "ola", cls: string, opts: { speaking?: boolean; level?: "quiet" | null } = {}): HTMLElement {
  const person = people[who];
  return h(
    "div",
    { class: `pcr-tile ${cls}${opts.speaking ? " is-speaking" : ""}`, "data-testid": `tile-${who}` },
    camera(who, person.you),
    nameChip(person, opts),
  );
}

function invitePlaceholder(cls: string): HTMLElement {
  return h(
    "div",
    { class: `pcr-invite ${cls}`, "data-testid": "call-alone" },
    h("span", { class: "pcr-invite-icon" }, icon("people")),
    h("strong", {}, t("proto.alone.title")),
    h("p", {}, t("proto.alone.body")),
    h("button", { type: "button", class: "pcr-btn is-primary" }, glyph("link"), t("room.invite.copy")),
  );
}

function peoplePanel(cls: string, onClose: () => void): HTMLElement {
  const row = (who: "daniel" | "ola", status: string): HTMLElement => {
    const person = people[who];
    return h(
      "li",
      { class: "pcr-roster-row" },
      h("span", { class: `pcr-avatar is-${who}` }, person.initial),
      h(
        "div",
        { class: "pcr-roster-main" },
        h("span", { class: "pcr-roster-name" }, person.name, person.you ? h("span", { class: "pcr-tag is-flat" }, t("roster.you")) : null, person.host ? h("span", { class: "pcr-tag is-flat" }, t("roster.host")) : null),
        h("span", { class: "pcr-roster-status" }, h("span", { class: "pcr-dot is-live is-small" }), status),
      ),
      h("button", { type: "button", class: "pcr-icon-btn", "aria-label": t("mod.mute.label", { name: person.name }) }, glyph("mic")),
      h("button", { type: "button", class: "pcr-icon-btn", "aria-label": t("common.actions") }, icon("more")),
    );
  };
  const toggle = (label: MessageKey, on: boolean): HTMLElement =>
    h("label", { class: "pcr-switch-row" }, h("span", {}, t(label)), h("input", { type: "checkbox", class: "pcr-switch", role: "switch", checked: on }));
  return h(
    "aside",
    { class: `pcr-panel ${cls}`, "aria-label": t("panel.people"), "data-testid": "panel" },
    h(
      "div",
      { class: "pcr-panel-head" },
      h(
        "div",
        { class: "pcr-tabs", role: "tablist" },
        h("button", { type: "button", role: "tab", class: "pcr-tab is-on", "aria-selected": "true" }, t("panel.people")),
        h("button", { type: "button", role: "tab", class: "pcr-tab", "aria-selected": "false" }, t("panel.recording")),
      ),
      h("button", { type: "button", class: "pcr-icon-btn", "aria-label": t("panel.close"), onclick: onClose }, icon("close")),
    ),
    h(
      "div",
      { class: "pcr-panel-body" },
      h("p", { class: "pcr-muted" }, t("mod.seats", { used: 2, max: 5 })),
      h("ul", { class: "pcr-roster" }, row("daniel", t("take.ready.recording")), row("ola", t("take.ready.recording"))),
      h("h3", { class: "pcr-panel-h" }, t("mod.waiting.title")),
      h("p", { class: "pcr-muted" }, t("mod.waiting.empty")),
      h("h3", { class: "pcr-panel-h" }, t("room.invite.title")),
      h("div", { class: "pcr-copy" }, h("input", { type: "text", readonly: true, value: `https://rec.synchq.pl/join/${SESSION}`, "aria-label": t("room.invite.label") }), h("button", { type: "button", class: "pcr-btn", "aria-label": t("room.invite.copy") }, glyph("link"), t("proto.copy"))),
      h("h3", { class: "pcr-panel-h" }, t("mod.settings")),
      toggle("mod.lobby", true),
      toggle("mod.lock", false),
      toggle("mod.autoTake", true),
      h("button", { type: "button", class: "pcr-btn is-wide" }, glyph("micOff"), t("mod.muteAll")),
    ),
  );
}

interface ToolItem {
  id: string;
  glyph: string;
  label: MessageKey;
  caret?: boolean;
  tone?: "danger" | "active";
  badge?: string;
}

const CALL_TOOLS: ToolItem[] = [
  { id: "mic", glyph: "mic", label: "proto.tb.mic", caret: true },
  { id: "camera", glyph: "camera", label: "proto.tb.camera", caret: true },
  { id: "share", glyph: "present", label: "proto.tb.share" },
  { id: "sound", glyph: "volume", label: "proto.tb.sound" },
  { id: "studio", glyph: "studio", label: "proto.tb.studio" },
  { id: "more", glyph: "more", label: "proto.tb.more" },
];

function toolButton(item: ToolItem, cls: string): HTMLElement {
  return h(
    "button",
    { type: "button", class: `${cls}${item.tone ? ` is-${item.tone}` : ""}`, "data-testid": `tb-${item.id}`, "aria-label": t(item.label), "aria-pressed": item.tone === "active" ? "true" : undefined },
    h("span", { class: `${cls}-icon` }, glyph(item.glyph), item.badge ? h("span", { class: "pcr-badge" }, item.badge) : null),
    h("span", { class: `${cls}-label` }, t(item.label)),
    item.caret ? h("span", { class: `${cls}-caret` }, glyph("chevronDown")) : null,
  );
}

function takeButton(mode: TakeMode, cls: string): HTMLElement {
  const stop = mode === "recording";
  return h(
    "button",
    { type: "button", class: `${cls} ${stop ? "is-stop" : "is-start"}${mode === "speech" ? " is-nudge" : ""}`, "data-testid": stop ? "take-stop" : "take-start", "aria-label": t(stop ? "take.stop" : "take.start") },
    h("span", { class: stop ? "pcr-stop-glyph" : "pcr-rec-glyph" }),
    h("span", { class: "pcr-take-long" }, t(stop ? "take.stop" : "take.start")),
    h("span", { class: "pcr-take-short" }, t(stop ? "proto.take.short.stop" : "proto.take.short.start")),
  );
}

function takeMode(state: State): TakeMode {
  if (state === "notices" || state === "notices-open") return "speech";
  return "recording";
}

// ---------- direction A: "Pulpit reżysera" ----------
// Docked: an overlay strip over the top of the pictures (brand, session, take state, one notice lane), equal tiles that fill the
// stage edge to edge, a docked console bar with icon and label under the pictures, a docked side panel that narrows the stage.

function lobbyA(): HTMLElement {
  return h(
    "div",
    { class: "pcr pcr-a pcr-lobby-a", "data-call": "true" },
    h("div", { class: "pcr-a-lobbytop" }, h("div", { class: "pcr-chip-group" }, brand(true), langSwitch("is-mini"))),
    h(
      "main",
      { class: "pcr-a-lobbycard" },
      h(
        "div",
        { class: "pcr-a-preview" },
        h("div", { class: "pcr-a-preview-frame" }, camera("ola", true), h("div", { class: "pcr-name" }, h("span", { class: "pcr-name-mic" }, h("span", { class: "pcr-bars" }, h("i"), h("i"), h("i"))), h("span", { class: "pcr-name-text" }, "Ola Nowak"))),
        h(
          "div",
          { class: "pcr-a-preview-tools" },
          toolButton({ id: "mic", glyph: "mic", label: "proto.tb.mic" }, "pcr-lt"),
          toolButton({ id: "camera", glyph: "camera", label: "proto.tb.camera" }, "pcr-lt"),
          toolButton({ id: "studio", glyph: "studio", label: "proto.tb.studio" }, "pcr-lt"),
          h("span", { class: "pcr-grow" }),
          toolButton({ id: "more", glyph: "more", label: "proto.tb.more" }, "pcr-lt"),
        ),
      ),
      lobbyForm("pcr-a-form"),
    ),
  );
}

function lobbyForm(cls: string): HTMLElement {
  const select = (label: MessageKey, glyphName: string, value: string): HTMLElement =>
    h("label", { class: "pcr-field" }, h("span", { class: "pcr-field-label" }, glyph(glyphName), t(label)), h("span", { class: "pcr-select" }, h("select", {}, h("option", {}, value)), glyph("chevronDown")));
  return h(
    "form",
    { class: `pcr-form ${cls}`, onsubmit: (e: Event) => e.preventDefault() },
    h("p", { class: "pcr-eyebrow" }, t("room.session", { id: SESSION }), h("span", { class: "pcr-eyebrow-sep" }), t("proto.lobby.host", { name: "Daniel" })),
    h("h1", { class: "pcr-form-title" }, t("proto.lobby.ready")),
    h("p", { class: "pcr-muted" }, t("proto.lobby.check")),
    h("label", { class: "pcr-field" }, h("span", { class: "pcr-field-label" }, t("join.name")), h("input", { type: "text", value: "Ola Nowak", "data-testid": "join-name" })),
    select("setup.mic", "mic", "MacBook Pro Microphone (Built-in)"),
    h("div", { class: "pcr-meter", "aria-label": t("setup.level") }, h("span", { class: "pcr-meter-fill" })),
    select("setup.camera", "camera", "FaceTime HD Camera (D288:CE50)"),
    h(
      "label",
      { class: "pcr-switch-row is-boxed" },
      h("span", { class: "pcr-switch-text" }, h("strong", {}, glyph("headphones"), t("hp.toggle")), h("small", {}, t("hp.guess.undetermined"))),
      h("input", { type: "checkbox", class: "pcr-switch", role: "switch" }),
    ),
    h("button", { type: "submit", class: "pcr-btn is-primary is-large", "data-testid": "join-submit" }, t("join.button")),
  );
}

function callA(state: State, rerender: () => void): HTMLElement {
  const panelOpen = state === "panel";
  const alone = state === "notices" || state === "notices-open";
  const mode = takeMode(state);
  const items = notices(state);
  const stage = h(
    "section",
    { class: `pcr-a-stage${alone ? " is-alone" : ""}`, "data-testid": "stage" },
    tile("daniel", "pcr-a-tile"),
    alone ? invitePlaceholder("pcr-a-tile is-empty") : tile("ola", "pcr-a-tile", { speaking: state !== "notices-rec", level: state === "notices-rec" ? "quiet" : null }),
    h(
      "div",
      { class: "pcr-a-strip" },
      h("div", { class: "pcr-a-strip-left" }, h("div", { class: "pcr-chip-group pcr-over" }, brand(true), langSwitch("is-mini")), sessionChip("pcr-over")),
      h("div", { class: "pcr-a-strip-mid" }, takePill(mode, "pcr-over", false), lane(items, state === "notices-open", "pcr-over")),
      h(
        "div",
        { class: "pcr-a-strip-right" },
        h(
          "div",
          { class: "pcr-seg pcr-over", role: "group", "aria-label": t("call.layout.title") },
          h("button", { type: "button", class: "pcr-seg-btn is-on", "aria-label": t("call.layout.grid") }, icon("grid")),
          h("button", { type: "button", class: "pcr-seg-btn", "aria-label": t("call.layout.spotlight") }, icon("spotlight")),
          h("button", { type: "button", class: "pcr-seg-btn", "aria-label": t("call.layout.sidebar") }, icon("sidebar")),
        ),
      ),
    ),
  );
  const bar = h(
    "footer",
    { class: "pcr-a-console", role: "toolbar", "aria-label": t("call.toolbar"), "data-testid": "toolbar" },
    h("div", { class: "pcr-a-console-left" }, takeButton(mode, "pcr-a-take")),
    h("div", { class: "pcr-a-console-mid" }, ...CALL_TOOLS.map((item) => toolButton(item, "pcr-ct"))),
    h(
      "div",
      { class: "pcr-a-console-right" },
      toolButton({ id: "people", glyph: "people", label: "proto.tb.people", tone: panelOpen ? "active" : undefined, badge: alone ? undefined : "2" }, "pcr-ct"),
      toolButton({ id: "recording", glyph: "record", label: "proto.tb.recording" }, "pcr-ct"),
      h("span", { class: "pcr-a-console-sep", "aria-hidden": "true" }),
      toolButton({ id: "leave", glyph: "leave", label: "proto.tb.leave", tone: "danger" }, "pcr-ct"),
    ),
  );
  return h(
    "div",
    { class: `pcr pcr-a pcr-call-a${panelOpen ? " has-panel" : ""}`, "data-call": "true" },
    stage,
    panelOpen ? peoplePanel("pcr-a-panel", rerender) : null,
    bar,
  );
}

// ---------- direction B: "Pływające szkło" ----------
// Immersive: the other person fills the whole window, you float as a picture in picture, every control is an island over the
// picture (no blur: the tint carries the contrast), the take state and the notices share one island at the top.

function lobbyB(): HTMLElement {
  return h(
    "div",
    { class: "pcr pcr-b pcr-lobby-b", "data-call": "true" },
    h("div", { class: "pcr-b-full" }, camera("ola", true)),
    h("div", { class: "pcr-b-topleft" }, h("div", { class: "pcr-chip-group pcr-over" }, brand(true), langSwitch("is-mini"))),
    h(
      "div",
      { class: "pcr-b-lobbyhello" },
      h("div", { class: "pcr-b-lobbydock pcr-over" }, toolButton({ id: "mic", glyph: "mic", label: "proto.tb.mic" }, "pcr-dk"), toolButton({ id: "camera", glyph: "camera", label: "proto.tb.camera" }, "pcr-dk"), toolButton({ id: "studio", glyph: "studio", label: "proto.tb.studio" }, "pcr-dk")),
    ),
    lobbyForm("pcr-b-form pcr-over"),
  );
}

function callB(state: State, rerender: () => void): HTMLElement {
  const panelOpen = state === "panel";
  const alone = state === "notices" || state === "notices-open";
  const mode = takeMode(state);
  const items = notices(state);
  const island = h(
    "div",
    { class: `pcr-b-island pcr-over is-${mode}` },
    takePill(mode, "is-bare", true),
    items.length > 0 ? h("span", { class: "pcr-b-island-sep", "aria-hidden": "true" }) : null,
    lane(items, state === "notices-open", "is-bare"),
  );
  return h(
    "div",
    { class: `pcr pcr-b pcr-call-b${panelOpen ? " has-panel" : ""}${alone ? " is-alone" : ""}`, "data-call": "true" },
    h("section", { class: "pcr-b-full", "data-testid": "stage" }, alone ? tile("daniel", "pcr-b-main") : tile("ola", "pcr-b-main", { speaking: state !== "notices-rec", level: state === "notices-rec" ? "quiet" : null })),
    alone ? null : tile("daniel", "pcr-b-pip"),
    h("div", { class: "pcr-b-topleft" }, h("div", { class: "pcr-chip-group pcr-over" }, brand(true), langSwitch("is-mini")), sessionChip("pcr-over")),
    island,
    alone ? invitePlaceholder("pcr-b-invite pcr-over") : null,
    panelOpen ? peoplePanel("pcr-b-panel pcr-over", rerender) : null,
    h(
      "footer",
      { class: "pcr-b-dock pcr-over", role: "toolbar", "aria-label": t("call.toolbar"), "data-testid": "toolbar" },
      takeButton(mode, "pcr-b-take"),
      h("span", { class: "pcr-b-dock-sep", "aria-hidden": "true" }),
      ...CALL_TOOLS.map((item) => toolButton(item, "pcr-dk")),
      h("span", { class: "pcr-b-dock-sep", "aria-hidden": "true" }),
      toolButton({ id: "people", glyph: "people", label: "proto.tb.people", tone: panelOpen ? "active" : undefined, badge: alone ? undefined : "2" }, "pcr-dk"),
      toolButton({ id: "recording", glyph: "record", label: "proto.tb.recording" }, "pcr-dk"),
      toolButton({ id: "leave", glyph: "leave", label: "proto.tb.leave", tone: "danger" }, "pcr-dk"),
    ),
  );
}

// ---------- the switcher (prototype chrome, never part of a direction) ----------

function switcher(variant: Variant, state: State, go: (v: Variant, s: State) => void): HTMLElement {
  const step = (delta: number): void => {
    const next = VARIANTS[(VARIANTS.indexOf(variant) + delta + VARIANTS.length) % VARIANTS.length] ?? "A";
    go(next, state);
  };
  const select = h("select", { class: "pcr-switcher-state", "aria-label": "state", onchange: () => go(variant, select.value as State) }, ...STATES.map((s) => h("option", { value: s, selected: s === state }, s)));
  return h(
    "div",
    { class: "pcr-switcher", role: "group", "aria-label": "Prototype" },
    h("button", { type: "button", onclick: () => step(-1), "aria-label": "previous variant" }, "‹"),
    h("span", { class: "pcr-switcher-label" }, `${variant} (${VARIANT_NAME[variant]})`),
    h("button", { type: "button", onclick: () => step(1), "aria-label": "next variant" }, "›"),
    select,
  );
}

export function prototypeCallRedesign(): HTMLElement {
  const root = h("div", { class: "pcr-root" });
  const params = new URLSearchParams(location.search);
  let variant: Variant = params.get("variant") === "B" ? "B" : "A";
  const asked = params.get("state") as State | null;
  let state: State = asked && STATES.includes(asked) ? asked : "call";
  const shot = params.get("shot") === "1";

  const go = (v: Variant, s: State): void => {
    variant = v;
    state = s;
    const next = new URLSearchParams(location.search);
    next.set("variant", v);
    next.set("state", s);
    history.replaceState(null, "", `${location.pathname}?${next.toString()}`);
    draw();
  };
  function draw(): void {
    for (const id of timers.splice(0)) clearInterval(id);
    const close = (): void => go(variant, "call");
    const screen = state === "lobby" ? (variant === "A" ? lobbyA() : lobbyB()) : variant === "A" ? callA(state, close) : callB(state, close);
    root.replaceChildren(screen, shot ? "" : switcher(variant, state, go));
  }
  document.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null;
    if (target && (target.closest("input, textarea, select, [contenteditable]") !== null)) return;
    if (event.key === "ArrowRight") go(VARIANTS[(VARIANTS.indexOf(variant) + 1) % VARIANTS.length] ?? "A", state);
    if (event.key === "ArrowLeft") go(VARIANTS[(VARIANTS.indexOf(variant) + VARIANTS.length - 1) % VARIANTS.length] ?? "A", state);
  });
  draw();
  return root;
}
