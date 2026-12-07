// PROTOTYPE S-1127 (throwaway): screenshots of both directions and the contrast check of every text over the pictures.
// Run: deploy/executor-browser run -- node scripts/proto-s1127/shoot.mjs OUT_DIR
// Starts the Vite dev server as its own child on an explicit port and stops it at the end; the browser comes from CDP_URL.
/* global process, console, fetch, setTimeout, document, Image, getComputedStyle, localStorage */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const out = path.resolve(process.argv[2] ?? "proto-shots");
mkdirSync(out, { recursive: true });
const port = Number(process.env.PROTO_PORT ?? 5297);
const base = `http://127.0.0.1:${port}/prototype/call-redesign`;

const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--port", String(port), "--strictPort", "--host", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"] });
let viteLog = "";
vite.stdout.on("data", (d) => (viteLog += d));
vite.stderr.on("data", (d) => (viteLog += d));
const stopVite = () => {
  if (vite.exitCode === null) vite.kill("SIGTERM");
};
process.on("exit", stopVite);

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`vite did not start:\n${viteLog}`);
}

const SHOTS = [
  ["lobby", "lobby", 1440, 900],
  ["call", "call", 1440, 900],
  ["panel", "panel", 1440, 900],
  ["notices", "notices", 1440, 900],
  ["notices-open", "notices-open", 1440, 900],
  ["notices-rec", "notices-rec", 1440, 900],
  ["mobile", "call", 390, 844],
  ["mobile-notices", "notices", 390, 844],
];

async function open(browser, url, width, height) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  await context.addInitScript(() => localStorage.setItem("syncrecord.lang", "pl"));
  const page = await context.newPage();
  await page.goto(url, { waitUntil: "networkidle" });
  await page.waitForSelector(".pcr");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => [...document.querySelectorAll("video")].every((v) => v.readyState >= 2));
  await page.waitForTimeout(900);
  return { context, page };
}

/**
 * WCAG contrast of every text over the pictures. The text is made transparent for one screenshot, so the pixels under each text box
 * are what the text really sits on (its chip, button or tag over the flat tile); the worst of five points inside the box counts.
 */
async function contrast(page) {
  const hide = await page.addStyleTag({ content: "* { color: transparent !important; -webkit-text-fill-color: transparent !important; caret-color: transparent !important; }" });
  await page.waitForTimeout(100);
  const png = (await page.screenshot()).toString("base64");
  await hide.evaluate((el) => el.remove());
  return page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const parse = (c) => {
      const m = c.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 };
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const rows = [];
    const surfaces = document.querySelectorAll(".pcr-over, .pcr-name, .pcr-lane-list");
    const seen = new Set();
    for (const surface of surfaces) {
      for (const el of surface.querySelectorAll("*")) {
        if (seen.has(el)) continue;
        const nodes = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
        const text = nodes.map((n) => n.textContent.trim()).join("");
        if (!text) continue;
        // the box of the glyphs themselves, not of the element (which may also hold an icon, a dot or a highlight edge)
        const range = document.createRange();
        range.setStartBefore(nodes[0]);
        range.setEndAfter(nodes[nodes.length - 1]);
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 || getComputedStyle(el).visibility === "hidden") continue;
        seen.add(el);
        const fg = parse(getComputedStyle(el).color);
        const points = [
          [rect.left + 1, rect.top + rect.height / 2],
          [rect.right - 1, rect.top + rect.height / 2],
          [rect.left + rect.width / 2, rect.top + 1],
          [rect.left + rect.width / 2, rect.bottom - 1],
          [rect.left + rect.width / 2, rect.top + rect.height / 2],
        ];
        let worst = Infinity;
        for (const [px, py] of points) {
          const [r, g, b] = ctx.getImageData(Math.round(px), Math.round(py), 1, 1).data;
          const mix = { r: fg.r * fg.a + r * (1 - fg.a), g: fg.g * fg.a + g * (1 - fg.a), b: fg.b * fg.a + b * (1 - fg.a) };
          const [hi, lo] = [lum(mix), lum({ r, g, b })].sort((a, b) => b - a);
          worst = Math.min(worst, (hi + 0.05) / (lo + 0.05));
        }
        rows.push({ text: text.slice(0, 40), ratio: Math.round(worst * 100) / 100 });
      }
    }
    return rows;
  }, png);
}

/** Every element that blurs what is behind it, and whether it overlaps a playing video. */
async function blurOverVideo(page) {
  return page.evaluate(() => {
    const videos = [...document.querySelectorAll("video")].map((v) => v.getBoundingClientRect());
    const hits = [];
    for (const el of document.querySelectorAll(".pcr *, .pcr")) {
      const bf = getComputedStyle(el).backdropFilter;
      if (!bf || bf === "none") continue;
      const r = el.getBoundingClientRect();
      const over = videos.some((v) => r.left < v.right && r.right > v.left && r.top < v.bottom && r.bottom > v.top);
      hits.push({ el: el.className, over });
    }
    return hits;
  });
}

async function main() {
  await waitForServer();
  const browser = await chromium.connectOverCDP(process.env.CDP_URL);
  const report = { contrast: {}, blur: {} };
  try {
    for (const variant of ["A", "B"]) {
      for (const [name, state, width, height] of SHOTS) {
        const { context, page } = await open(browser, `${base}?variant=${variant}&state=${state}&shot=1`, width, height);
        await page.screenshot({ path: path.join(out, `${variant}-${name}.png`) });
        report.blur[`${variant}-${name}`] = await blurOverVideo(page);
        await context.close();
        console.log(`shot ${variant}-${name}`);
      }
      for (const tile of ["white", "black"]) {
        for (const [name, state, width, height] of SHOTS) {
          if (name === "notices-open") continue;
          const { context, page } = await open(browser, `${base}?variant=${variant}&state=${state}&shot=1&tile=${tile}`, width, height);
          const rows = await contrast(page);
          const min = rows.reduce((m, r) => (r.ratio < m.ratio ? r : m), { ratio: Infinity, text: "" });
          report.contrast[`${variant}-${name}-${tile}`] = { count: rows.length, min, below45: rows.filter((r) => r.ratio < 4.5) };
          await context.close();
        }
      }
    }
  } finally {
    await browser.close().catch(() => undefined);
    stopVite();
  }
  writeFileSync(path.join(out, "measure.json"), JSON.stringify(report, null, 2));
  for (const [k, v] of Object.entries(report.contrast)) console.log(`contrast ${k}: n=${v.count} min=${v.min.ratio} (${v.min.text}) below4.5=${v.below45.length}`);
  for (const [k, v] of Object.entries(report.blur)) console.log(`blur ${k}: ${v.map((x) => `${x.el.split(" ")[0]}${x.over ? " OVER-VIDEO" : ""}`).join(", ") || "none"}`);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    stopVite();
    process.exit(1);
  },
);
