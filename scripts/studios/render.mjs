#!/usr/bin/env node
/* global console, process */
// Renders the shared virtual studio backgrounds: five studios, five seats each.
//
// Everything is original work drawn in code. Each studio is a scene described
// as layers of elements with a world position and a depth. A seat is a camera
// at a different x offset that keeps looking at the same spot, so near layers
// move more than far ones and the five pictures show the same room from five
// places. The SVG is rasterised with headless Chromium (Playwright) and encoded
// to WebP with ffmpeg (libwebp). No images, fonts or services are used.
//
// Usage: node scripts/studios/render.mjs
// Needs: @playwright/test with an installed Chromium (set PLAYWRIGHT_BROWSERS_PATH
// when it is not in the default location) and ffmpeg with libwebp on PATH.

import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/web/assets/studios');

const W = 1280;
const H = 720;
const THUMB_W = 320;
const THUMB_H = 180;
const SEATS = 5;
const WEBP_QUALITY = 80;

// Camera model. Pixels per world unit at depth 1, horizon row, eye height (all
// seats share it, so the floor line stays put), the depth the cameras look at,
// and the sideways distance between neighbouring seats.
const F = 800;
const HORIZON = 300;
const EYE = 0.9;
const Z_FOCUS = 2;
const SEAT_STEP = 0.75;
const Z_WALL = 4.5;
const BLUR_K = 0.03;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const n = (v) => +v.toFixed(1);
const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
const mix = (a, b, t) => {
  const [r1, g1, b1] = hex(a);
  const [r2, g2, b2] = hex(b);
  const f = (x, y) => Math.round(x + (y - x) * t).toString(16).padStart(2, '0');
  return `#${f(r1, r2)}${f(g1, g2)}${f(b1, b2)}`;
};
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const range = (rng, lo, hi) => lo + rng() * (hi - lo);

const rect = (x, y, w, h, fill, extra = '') =>
  `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" fill="${fill}"${extra ? ' ' + extra : ''}/>`;
const circle = (x, y, r, fill, extra = '') =>
  `<circle cx="${n(x)}" cy="${n(y)}" r="${n(r)}" fill="${fill}"${extra ? ' ' + extra : ''}/>`;
const poly = (pts, fill, extra = '') =>
  `<polygon points="${pts.map(([x, y]) => `${n(x)},${n(y)}`).join(' ')}" fill="${fill}"${extra ? ' ' + extra : ''}/>`;
const line = (x1, y1, x2, y2, stroke, w, extra = '') =>
  `<line x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}" stroke="${stroke}" stroke-width="${n(w)}"${extra ? ' ' + extra : ''}/>`;

// ---------------------------------------------------------------------------
// Camera / render context for one seat
// ---------------------------------------------------------------------------

function makeContext(seat) {
  const camX = (seat - 2) * SEAT_STEP;
  let counter = 0;
  const ctx = {
    seat,
    camX,
    defs: [],
    // World position to screen. x sideways, y height above floor, z depth.
    X: (x, z) => W / 2 + F * ((x - camX) / z + camX / Z_FOCUS),
    Y: (y, z) => HORIZON + ((EYE - y) * F) / z,
    S: (len, z) => (len * F) / z,
    uid: () => `g${seat}_${counter++}`,
    // Pixel rectangle of a world box given centre x, bottom y, width, height.
    box(x, y, w, h, z) {
      const pw = (w * F) / z;
      const ph = (h * F) / z;
      return { x: ctx.X(x, z) - pw / 2, y: ctx.Y(y, z) - ph, w: pw, h: ph };
    },
    vis: (b, margin = 60) => b.x < W + margin && b.x + b.w > -margin && b.y < H + margin && b.y + b.h > -margin,
    // Gradients. Stops are [offset, colour, opacity?].
    lin(x1, y1, x2, y2, stops) {
      const id = ctx.uid();
      ctx.defs.push(
        `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}">${stops
          .map(([o, c, a = 1]) => `<stop offset="${o}" stop-color="${c}" stop-opacity="${a}"/>`)
          .join('')}</linearGradient>`,
      );
      return `url(#${id})`;
    },
    glow(x, y, z, r, color, a) {
      const id = ctx.uid();
      ctx.defs.push(
        `<radialGradient id="${id}"><stop offset="0" stop-color="${color}" stop-opacity="${a}"/><stop offset="0.5" stop-color="${color}" stop-opacity="${n(a * 0.35)}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`,
      );
      return circle(ctx.X(x, z), ctx.Y(y, z), ctx.S(r, z), `url(#${id})`);
    },
    // Radial gradient in pixels, for light pools.
    pool(cx, cy, rx, ry, color, a) {
      const id = ctx.uid();
      ctx.defs.push(
        `<radialGradient id="${id}"><stop offset="0" stop-color="${color}" stop-opacity="${a}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`,
      );
      return `<ellipse cx="${n(cx)}" cy="${n(cy)}" rx="${n(rx)}" ry="${n(ry)}" fill="url(#${id})"/>`;
    },
  };
  return ctx;
}

// ---------------------------------------------------------------------------
// Shared scene builders. All random data is produced once, when a scene is
// defined, so every seat sees the same room.
// ---------------------------------------------------------------------------

function makePlant(rng, count, len, hues, spread = 62) {
  const leaves = [];
  for (let i = 0; i < count; i++) {
    leaves.push({
      a: range(rng, -spread, spread),
      len: len * range(rng, 0.55, 1),
      wid: len * range(rng, 0.14, 0.26),
      tone: rng(),
      hue: pick(rng, hues),
    });
  }
  return leaves;
}

function drawPlant(c, z, x, plant, potW, potH, potColor, scale = 1, baseY = 0) {
  const pot = c.box(x, baseY, potW, potH, z);
  let s = '';
  if (potH > 0) s += rect(pot.x, pot.y, pot.w, pot.h, potColor, `rx="${n(pot.w * 0.08)}"`);
  const bx = c.X(x, z);
  const by = c.Y(baseY + potH, z);
  for (const lf of plant) {
    const L = c.S(lf.len * scale, z);
    const Wd = c.S(lf.wid * scale, z);
    s += `<ellipse cx="${n(bx)}" cy="${n(by - L / 2)}" rx="${n(Wd / 2)}" ry="${n(L / 2)}" fill="${mix(lf.hue[0], lf.hue[1], lf.tone)}" transform="rotate(${n(lf.a)} ${n(bx)} ${n(by)})"/>`;
  }
  return s;
}

function makeBokeh(rng, count, xr, yr, rr, colors, alpha) {
  const list = [];
  for (let i = 0; i < count; i++) {
    list.push({
      x: range(rng, -xr, xr),
      y: range(rng, yr[0], yr[1]),
      r: range(rng, rr[0], rr[1]),
      color: pick(rng, colors),
      a: range(rng, alpha[0], alpha[1]),
    });
  }
  return list;
}

function drawBokeh(c, z, list) {
  let s = '';
  for (const b of list) {
    const x = c.X(b.x, z);
    const y = c.Y(b.y, z);
    const r = c.S(b.r, z);
    if (x < -r || x > W + r || y < -r || y > H + r) continue;
    s += circle(x, y, r, b.color, `fill-opacity="${n(b.a)}" stroke="${b.color}" stroke-opacity="${n(Math.min(1, b.a + 0.18))}" stroke-width="${n(Math.max(1.5, r * 0.04))}"`);
  }
  return s;
}

// Floor boards or tiles in perspective. Lines run along the depth axis at
// world x multiples of `pitch`; seams cross them at the listed depths.
function drawFloorLines(c, { pitch, color, alpha, width, seamsZ = [], seamAlpha = alpha, zNear = 0.8 }) {
  let s = '';
  const half = 14;
  for (let x = -half; x <= half; x += pitch) {
    const x1 = c.X(x, Z_WALL);
    const x2 = c.X(x, zNear);
    if (Math.max(x1, x2) < -50 || Math.min(x1, x2) > W + 50) continue;
    s += line(x1, c.Y(0, Z_WALL), x2, c.Y(0, zNear), color, width, `stroke-opacity="${alpha}"`);
  }
  for (const z of seamsZ) {
    const y = c.Y(0, z);
    s += line(-100, y, W + 100, y, color, width, `stroke-opacity="${seamAlpha}"`);
  }
  return s;
}

function drawFloorBase(c, topColor, bottomColor) {
  const fy = c.Y(0, Z_WALL);
  return rect(-200, fy, W + 400, H - fy + 300, c.lin(0, fy, 0, H, [[0, topColor], [1, bottomColor]]));
}

// ---------------------------------------------------------------------------
// Studio 1: loft (warm brick, big steel windows, lamps, wooden floor)
// ---------------------------------------------------------------------------

function loftScene() {
  const rng = mulberry32(0x10f7);
  const bricks = [];
  for (let r = 0; r < 32; r++) {
    const off = (r % 2) * 0.13;
    for (let x = -7.4 + off; x < 7.4; x += 0.26) bricks.push([x, r * 0.105, rng(), rng()]);
  }
  const windowsX = [-5.1, -1.7, 1.7, 5.1];
  const skylines = windowsX.map(() => {
    const rects = [];
    for (let i = 0; i < 9; i++) rects.push({ u: rng(), w: range(rng, 0.06, 0.16), h: range(rng, 0.12, 0.5) });
    return rects;
  });
  const leafHues = [['#3f5d3a', '#5f7f4c']];
  const plantFar = makePlant(rng, 14, 0.9, leafHues);
  const plantNearL = makePlant(rng, 10, 0.95, leafHues, 42);
  const plantNearR = makePlant(rng, 10, 0.9, leafHues, 42);
  const bokeh = makeBokeh(rng, 16, 4, [0.4, 2.2], [0.1, 0.3], ['#ffcf8a', '#ffb870', '#ffe0b0'], [0.1, 0.22]);
  const bokehFar = makeBokeh(rng, 14, 6, [0.5, 2.4], [0.08, 0.2], ['#ffcf8a', '#ffe9c4'], [0.1, 0.2]);
  const seamsZ = [4.1, 3.7, 3.35, 3.0, 2.7, 2.42, 2.17, 1.95, 1.75, 1.57, 1.4, 1.25, 1.1, 0.96];

  const pendant = (c, z, x, y, color) => {
    const sx = c.X(x, z);
    const sy = c.Y(y, z);
    const w = c.S(0.55, z);
    const h = c.S(0.3, z);
    return (
      line(sx, -50, sx, sy - h, '#2b2320', Math.max(1.5, c.S(0.012, z))) +
      c.glow(x, y - 0.25, z, 0.95, color, 0.5) +
      `<path d="M${n(sx - w / 2)} ${n(sy)} A${n(w / 2)} ${n(h)} 0 0 1 ${n(sx + w / 2)} ${n(sy)} Z" fill="#33261f"/>` +
      `<ellipse cx="${n(sx)}" cy="${n(sy)}" rx="${n(w / 2)}" ry="${n(h * 0.16)}" fill="#ffd9a0"/>`
    );
  };

  return {
    id: 'loft',
    tone: { sat: 0.88, flat: '#7a5846', flatA: 0.3, vig: 0.38, tint: '#ffb070', tintA: 0.04 },
    layers: [
      {
        z: Z_WALL,
        draw(c, z) {
          let s = rect(-200, -200, W + 400, H + 400, '#47291f');
          for (const [bx, by, t, u] of bricks) {
            const b = c.box(bx, by, 0.245, 0.096, z);
            if (!c.vis(b)) continue;
            s += rect(b.x, b.y, b.w, b.h, mix('#8a4d37', '#b3735a', t * 0.75 + u * 0.25));
          }
          return s;
        },
      },
      {
        z: Z_WALL - 0.01,
        draw(c, z) {
          let s = '';
          windowsX.forEach((wx, i) => {
            const fr = c.box(wx, 0.6, 1.5, 2.2, z);
            if (!c.vis(fr, 200)) return;
            const pad = c.S(0.06, z);
            s += c.glow(wx, 1.7, z, 1.9, '#ffd9a0', 0.32);
            s += rect(fr.x, fr.y, fr.w, fr.h, '#2e2724');
            const gx = fr.x + pad;
            const gy = fr.y + pad;
            const gw = fr.w - pad * 2;
            const gh = fr.h - pad * 2;
            s += rect(gx, gy, gw, gh, c.lin(0, gy, 0, gy + gh, [[0, '#f4e0bd'], [1, '#e6c493']]));
            for (const sk of skylines[i]) {
              s += rect(gx + sk.u * gw, gy + gh * (1 - sk.h), gw * sk.w, gh * sk.h, '#cfa072', 'fill-opacity="0.55"');
            }
            const t = Math.max(2, c.S(0.04, z));
            for (let k = 1; k < 3; k++) s += rect(gx + (gw * k) / 3 - t / 2, gy, t, gh, '#2e2724');
            for (let k = 1; k < 5; k++) s += rect(gx, gy + (gh * k) / 5 - t / 2, gw, t, '#2e2724');
            s += rect(fr.x - pad, fr.y + fr.h, fr.w + pad * 2, pad * 1.2, '#3a2e29');
          });
          return s;
        },
      },
      {
        z: Z_WALL - 0.02,
        blur: 3.5,
        draw(c) {
          const fy = c.Y(0, Z_WALL);
          return (
            drawFloorBase(c, '#8a5c40', '#563826') +
            drawFloorLines(c, { pitch: 0.34, color: '#2e1c12', alpha: 0.4, width: 2, seamsZ, seamAlpha: 0.22 }) +
            rect(-100, fy - 3, W + 200, 8, '#2c1a13', 'fill-opacity="0.5"') +
            c.pool(c.X(-2.4, 3), c.Y(0, 3) + 14, 260, 60, '#ffd9a0', 0.3) +
            c.pool(c.X(1.6, 3.4), c.Y(0, 3.4) + 10, 240, 50, '#ffd9a0', 0.2)
          );
        },
      },
      {
        z: 4.2,
        draw: (c, z) => drawBokeh(c, z, bokehFar),
      },
      {
        z: 3.5,
        draw(c, z) {
          // Sofa on the right, plant on the left, pendant lamps hanging from above.
          const base = c.box(2.9, 0, 2.5, 0.42, z);
          const back = c.box(2.9, 0.3, 2.5, 0.62, z);
          const arm = c.box(1.75, 0.2, 0.28, 0.5, z);
          let s = rect(back.x, back.y, back.w, back.h, '#3a2a24', `rx="${n(back.h * 0.18)}"`);
          s += rect(base.x, base.y, base.w, base.h, '#4a352d', `rx="${n(base.h * 0.2)}"`);
          s += rect(arm.x, arm.y, arm.w, arm.h, '#44312a', `rx="${n(arm.w * 0.3)}"`);
          s += drawPlant(c, z, -3.5, plantFar, 0.5, 0.5, '#3b302b');
          s += pendant(c, z, -1.3, 1.9, '#ffcf8a');
          s += pendant(c, z, 1.9, 1.95, '#ffcf8a');
          return s;
        },
      },
      {
        z: 3.0,
        draw(c, z) {
          // Standing lamp.
          const x = -2.6;
          const sx = c.X(x, z);
          return (
            c.glow(x, 1.6, z, 0.9, '#ffd9a0', 0.45) +
            line(sx, c.Y(0, z), sx, c.Y(1.55, z), '#231c19', c.S(0.03, z)) +
            rect(sx - c.S(0.15, z), c.Y(0.04, z), c.S(0.3, z), c.S(0.04, z), '#231c19') +
            poly(
              [
                [sx - c.S(0.2, z), c.Y(1.55, z)],
                [sx + c.S(0.2, z), c.Y(1.55, z)],
                [sx + c.S(0.12, z), c.Y(1.8, z)],
                [sx - c.S(0.12, z), c.Y(1.8, z)],
              ],
              '#e7c08c',
            )
          );
        },
      },
      { z: 2.5, draw: (c, z) => drawBokeh(c, z, bokeh) },
      {
        z: 1.3,
        draw(c, z) {
          return drawPlant(c, z, -1.2, plantNearL, 0.0, 0, '#000', 1, -0.7) + drawPlant(c, z, 1.25, plantNearR, 0.0, 0, '#000', 1, -0.7);
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Studio 2: library (dark green and walnut shelves, books, reading lamp, brass)
// ---------------------------------------------------------------------------

function libraryScene() {
  const rng = mulberry32(0x11b2);
  const spineColors = ['#6b2a2a', '#8a6a2f', '#2d3f5c', '#d8c9a3', '#3d5a45', '#5a3a24', '#7a4a3a', '#b08d4a', '#38384f', '#a37b5a'];
  const BAY = 1.8;
  const bayIds = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
  const shelfYs = [0.62, 1.09, 1.56, 2.03, 2.5];
  // Bay kinds: books, painting (bay 0), lit niche with globe (bay 1), mirror-like dark glass (bay -2).
  const kindOf = (i) => (i === 0 ? 'painting' : i === 1 ? 'niche' : i === -2 ? 'cabinet' : 'books');
  const books = [];
  for (const i of bayIds) {
    const kind = kindOf(i);
    const x0 = i * BAY - BAY / 2 + 0.07;
    const x1 = i * BAY + BAY / 2 - 0.07;
    shelfYs.forEach((sy, row) => {
      if (kind === 'painting' && row >= 1 && row <= 3) return;
      if (kind === 'niche' && row >= 2 && row <= 3) return;
      if (kind === 'cabinet' && row >= 1 && row <= 2) return;
      let x = x0 + range(rng, 0, 0.08);
      while (x < x1 - 0.05) {
        const w = range(rng, 0.035, 0.095);
        if (x + w > x1) break;
        if (rng() < 0.06) {
          x += range(rng, 0.1, 0.3);
          continue;
        }
        books.push({ x: x + w / 2, y: sy + 0.04, w, h: range(rng, 0.25, 0.42), color: pick(rng, spineColors), t: rng() });
        x += w + 0.004;
      }
    });
  }
  const paintingShapes = [];
  for (let i = 0; i < 6; i++) {
    paintingShapes.push({ u: range(rng, 0.1, 0.9), v: range(rng, 0.2, 0.9), r: range(rng, 0.08, 0.22), color: pick(rng, ['#8a6a3a', '#496a58', '#7a3e36', '#c9b58a', '#2b3a4a']) });
  }
  const plantL = makePlant(rng, 11, 1.0, [['#1f3a2a', '#35553b']], 42);
  const bokeh = makeBokeh(rng, 10, 3, [0.3, 1.8], [0.1, 0.25], ['#e8b96a', '#f4d79a'], [0.1, 0.2]);
  const bokehFar = makeBokeh(rng, 12, 6, [0.5, 2.2], [0.06, 0.16], ['#e8b96a'], [0.08, 0.16]);

  return {
    id: 'library',
    tone: { sat: 0.85, flat: '#3a4538', flatA: 0.3, vig: 0.45, tint: '#e0a85a', tintA: 0.03 },
    layers: [
      {
        z: Z_WALL,
        draw(c, z) {
          let s = rect(-200, -200, W + 400, H + 400, '#1b3328');
          // Walnut uprights and shelf planks, lower cabinet band and crown moulding.
          for (const i of bayIds) {
            const x = i * BAY;
            const bayBox = c.box(x, 0, BAY, 2.62, z);
            if (!c.vis(bayBox, 200)) continue;
            const up = c.box(x - BAY / 2, 0, 0.12, 2.7, z);
            s += rect(up.x, up.y, up.w, up.h, '#4a2e1f');
            const back = c.box(x, 0.6, BAY - 0.12, 1.98, z);
            s += rect(back.x, back.y, back.w, back.h, '#142a20');
            if (kindOf(i) === 'niche') {
              const nb = c.box(x, 1.5, 1.4, 1.0, z);
              s += rect(nb.x, nb.y, nb.w, nb.h, '#d9a65a', 'fill-opacity="0.5"');
              s += c.glow(x, 2.0, z, 1.1, '#ffd08a', 0.5);
            }
            for (const sy of shelfYs) {
              const sh = c.box(x, sy - 0.03, BAY - 0.1, 0.05, z);
              s += rect(sh.x, sh.y, sh.w, sh.h, '#5a3a26');
            }
            const cab = c.box(x, 0, BAY - 0.1, 0.58, z);
            s += rect(cab.x, cab.y, cab.w, cab.h, '#3f2819');
            for (let d = 0; d < 2; d++) {
              const door = c.box(x - 0.43 + d * 0.86, 0.05, 0.8, 0.48, z);
              s += rect(door.x, door.y, door.w, door.h, '#523521', `stroke="#2e1c10" stroke-width="${n(Math.max(1, c.S(0.012, z)))}"`);
              s += circle(door.x + door.w * (d ? 0.12 : 0.88), door.y + door.h * 0.5, c.S(0.02, z), '#c9a85a');
            }
          }
          const crown = c.box(0, 2.62, 16, 0.14, z);
          s += rect(crown.x, crown.y, crown.w, crown.h, '#4a2e1f');
          return s;
        },
      },
      {
        z: Z_WALL - 0.01,
        draw(c, z) {
          let s = '';
          for (const b of books) {
            const r = c.box(b.x, b.y, b.w, b.h, z);
            if (!c.vis(r)) continue;
            s += rect(r.x, r.y, r.w, r.h, mix(b.color, '#101010', b.t * 0.28));
            if (b.t > 0.7) s += rect(r.x, r.y + r.h * 0.18, r.w, Math.max(1, r.h * 0.04), '#c9a85a', 'fill-opacity="0.8"');
          }
          // Painting in bay 0, globe in the niche of bay 1, glass cabinet in bay -2.
          const p = c.box(0, 1.12, 1.3, 1.1, z);
          s += rect(p.x - 5, p.y - 5, p.w + 10, p.h + 10, '#6a4a2a');
          s += rect(p.x, p.y, p.w, p.h, c.lin(0, p.y, 0, p.y + p.h, [[0, '#4a6a5a'], [1, '#233a30']]));
          for (const sh of paintingShapes) s += circle(p.x + sh.u * p.w, p.y + sh.v * p.h, sh.r * p.h, sh.color, 'fill-opacity="0.8"');
          const gl = c.box(BAY, 1.55, 0.5, 0.5, z);
          s += circle(gl.x + gl.w / 2, gl.y + gl.h / 2, gl.w / 2, '#8a6a3a');
          s += line(gl.x + gl.w / 2, gl.y + gl.h, gl.x + gl.w / 2, gl.y + gl.h * 1.2, '#c9a85a', Math.max(2, c.S(0.03, z)));
          const cg = c.box(-2 * BAY, 1.07, 1.55, 0.95, z);
          s += rect(cg.x, cg.y, cg.w, cg.h, '#0e1d17', 'fill-opacity="0.85"');
          s += rect(cg.x, cg.y, cg.w, cg.h, 'none', `stroke="#c9a85a" stroke-width="${n(Math.max(2, c.S(0.025, z)))}"`);
          // Brass ladder rail.
          s += rect(-100, c.Y(2.45, z), W + 200, Math.max(2, c.S(0.025, z)), '#c9a85a');
          return s;
        },
      },
      {
        z: Z_WALL - 0.02,
        blur: 3.5,
        draw(c) {
          const fy = c.Y(0, Z_WALL);
          // Rug in perspective.
          const q = [
            [-2.2, 3.9],
            [2.2, 3.9],
            [2.4, 1.0],
            [-2.4, 1.0],
          ].map(([x, zz]) => [c.X(x, zz), c.Y(0, zz)]);
          const inner = [
            [-1.95, 3.7],
            [1.95, 3.7],
            [2.1, 1.2],
            [-2.1, 1.2],
          ].map(([x, zz]) => [c.X(x, zz), c.Y(0, zz)]);
          return (
            drawFloorBase(c, '#3d291c', '#27180f') +
            drawFloorLines(c, { pitch: 0.4, color: '#150b06', alpha: 0.45, width: 2, seamsZ: [4.1, 3.6, 3.1, 2.7, 2.35, 2.05, 1.8, 1.55, 1.35, 1.15] , seamAlpha: 0.2}) +
            poly(q, '#4a2222') +
            poly(inner, '#5a2929') +
            rect(-100, fy - 3, W + 200, 8, '#10090a', 'fill-opacity="0.5"') +
            c.pool(c.X(2.2, 2.6), c.Y(0, 2.6) + 8, 220, 50, '#ffd08a', 0.28)
          );
        },
      },
      { z: 4.2, draw: (c, z) => drawBokeh(c, z, bokehFar) },
      {
        z: 3.3,
        draw(c, z) {
          // Leather armchair on the left, brass floor lamp on the far right.
          const x = -2.6;
          const back = c.box(x, 0.25, 1.1, 0.95, z);
          const seat = c.box(x, 0.12, 1.2, 0.36, z);
          const armL = c.box(x - 0.58, 0.1, 0.2, 0.55, z);
          const armR = c.box(x + 0.58, 0.1, 0.2, 0.55, z);
          let s = rect(back.x, back.y, back.w, back.h, '#4a1f1c', `rx="${n(back.w * 0.12)}"`);
          s += rect(armL.x, armL.y, armL.w, armL.h, '#57261f', `rx="${n(armL.w * 0.4)}"`);
          s += rect(armR.x, armR.y, armR.w, armR.h, '#57261f', `rx="${n(armR.w * 0.4)}"`);
          s += rect(seat.x, seat.y, seat.w, seat.h, '#5f2b24', `rx="${n(seat.h * 0.3)}"`);
          const lx = 3.2;
          const sx = c.X(lx, z);
          s += c.glow(lx, 1.7, z, 1.0, '#ffd08a', 0.45);
          s += line(sx, c.Y(0.05, z), sx, c.Y(1.6, z), '#9a7a3a', c.S(0.03, z));
          s += poly(
            [
              [sx - c.S(0.18, z), c.Y(1.6, z)],
              [sx + c.S(0.18, z), c.Y(1.6, z)],
              [sx + c.S(0.1, z), c.Y(1.85, z)],
              [sx - c.S(0.1, z), c.Y(1.85, z)],
            ],
            '#e9c88c',
          );
          return s;
        },
      },
      {
        z: 2.7,
        draw(c, z) {
          // Desk with reading lamp (banker's lamp: green shade, brass stem).
          const dx = 1.8;
          const top = c.box(dx, 0.72, 1.7, 0.06, z);
          const body = c.box(dx, 0, 1.6, 0.72, z);
          let s = rect(body.x, body.y, body.w, body.h, '#2b1a10');
          s += rect(top.x, top.y, top.w, top.h, '#4d311f');
          const lx = dx + 0.22;
          const sx = c.X(lx, z);
          const baseY = c.Y(0.78, z);
          s += c.glow(lx, 1.22, z, 0.9, '#ffd08a', 0.5);
          s += rect(sx - c.S(0.1, z), baseY - c.S(0.03, z), c.S(0.2, z), c.S(0.03, z), '#c9a85a');
          s += line(sx, baseY, sx, baseY - c.S(0.35, z), '#c9a85a', c.S(0.018, z));
          s += `<path d="M${n(sx - c.S(0.17, z))} ${n(baseY - c.S(0.3, z))} Q${n(sx)} ${n(baseY - c.S(0.62, z))} ${n(sx + c.S(0.17, z))} ${n(baseY - c.S(0.3, z))} Z" fill="#1f5a3c"/>`;
          const stack = c.box(dx - 0.45, 0.78, 0.4, 0.12, z);
          s += rect(stack.x, stack.y, stack.w, stack.h, '#6b2a2a');
          return s;
        },
      },
      { z: 2.3, draw: (c, z) => drawBokeh(c, z, bokeh) },
      {
        z: 1.35,
        draw(c, z) {
          return drawPlant(c, z, -1.25, plantL, 0, 0, '#000', 1, -0.75) + c.glow(1.4, 1.0, z, 0.55, '#ffd08a', 0.3);
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Studio 3: terrace (bright daylight, sky, hills and city, plants, light wood)
// ---------------------------------------------------------------------------

function terraceScene() {
  const rng = mulberry32(0x7e44ace);
  const clouds = [];
  for (let i = 0; i < 9; i++) {
    clouds.push({ x: range(rng, -60, 60), y: range(rng, 8, 22), w: range(rng, 10, 24), h: range(rng, 1.2, 2.4), a: range(rng, 0.3, 0.55) });
  }
  const ridge = (base, amp, seed, freq) => {
    const pts = [];
    for (let x = -80; x <= 80; x += 1.5) {
      pts.push([x, base + amp * Math.sin(x * freq + seed) + amp * 0.5 * Math.sin(x * freq * 2.3 + seed * 1.7)]);
    }
    return pts;
  };
  const hillsFar = ridge(3.6, 1.4, 1.2, 0.05);
  const hillsMid = ridge(2.2, 1.0, 3.4, 0.07);
  const buildings = [];
  for (let x = -22; x < 22; ) {
    const w = range(rng, 0.5, 1.2);
    buildings.push({ x: x + w / 2, w, h: range(rng, 1.1, 3.4), tone: rng() });
    x += w + range(rng, 0, 0.2);
  }
  buildings.push({ x: 4.6, w: 0.9, h: 5.4, tone: 0.2 }, { x: -6.3, w: 1.6, h: 4.0, tone: 0.5 });
  const trees = [];
  for (let x = -20; x < 20; x += range(rng, 0.6, 1.1)) trees.push({ x, r: range(rng, 0.45, 0.8), tone: rng() });
  const leafHues = [['#4f8a4a', '#7fae66']];
  const olive = makePlant(rng, 22, 1.5, [['#6d8a5a', '#a6bd86']]);
  const shrubs = [-4.2, -2.4, -0.2, 2.3, 4.4].map(() => makePlant(rng, 10, 0.7, leafHues));
  const nearL = makePlant(rng, 10, 1.0, leafHues, 42);
  const nearR = makePlant(rng, 10, 0.95, leafHues, 42);
  const bulbs = [];
  for (let i = 0; i <= 14; i++) bulbs.push(i / 14);
  const slatZs = [];
  for (let y = 0.05; y < 1.0; y += 0.11) slatZs.push(y);
  const RAIL = 1.0;

  return {
    id: 'terrace',
    tone: { sat: 0.82, flat: '#cfd8d4', flatA: 0.28, vig: 0.16, tint: '#fff0d0', tintA: 0.05 },
    layers: [
      {
        z: 100,
        blur: 2,
        draw(c) {
          let s = rect(-100, -100, W + 200, HORIZON + 260, c.lin(0, 0, 0, HORIZON + 40, [[0, '#8fc3df'], [0.65, '#cfe5ea'], [1, '#f2e9d2']]));
          s += c.pool(130 - c.camX * 14, 70, 380, 200, '#fff4d8', 0.5);
          return s;
        },
      },
      {
        z: 60,
        draw(c, z) {
          let s = '';
          for (const cl of clouds) {
            const x = c.X(cl.x, z);
            const y = c.Y(cl.y, z);
            s += `<ellipse cx="${n(x)}" cy="${n(y)}" rx="${n(c.S(cl.w, z))}" ry="${n(c.S(cl.h, z))}" fill="#ffffff" fill-opacity="${n(cl.a)}"/>`;
          }
          return s;
        },
      },
      {
        z: 30,
        draw(c, z) {
          const pts = hillsFar.map(([x, h]) => [c.X(x, z), c.Y(h, z)]);
          return poly([...pts, [W + 100, H], [-100, H]], '#a9c3bb');
        },
      },
      {
        z: 18,
        draw(c, z) {
          const pts = hillsMid.map(([x, h]) => [c.X(x, z), c.Y(h, z)]);
          return poly([...pts, [W + 100, H], [-100, H]], '#98b8aa');
        },
      },
      {
        z: 10,
        draw(c, z) {
          let s = rect(-100, c.Y(0, z), W + 200, 400, '#8fae9c');
          for (const b of buildings) {
            const r = c.box(b.x, 0, b.w, b.h, z);
            if (!c.vis(r)) continue;
            s += rect(r.x, r.y, r.w, r.h, mix('#aebcc6', '#c5ccd0', b.tone));
          }
          return s;
        },
      },
      {
        z: 7,
        draw(c, z) {
          let s = '';
          for (const t of trees) {
            const x = c.X(t.x, z);
            if (x < -80 || x > W + 80) continue;
            s += circle(x, c.Y(0.35, z), c.S(t.r, z), mix('#6c9a70', '#8dba84', t.tone));
          }
          return s;
        },
      },
      {
        z: 4.6,
        draw(c, z) {
          // String lights across the top.
          let s = '';
          const x0 = c.X(-6, z);
          const x1 = c.X(6, z);
          const yTop = c.Y(2.4, z);
          let d = '';
          for (let i = 0; i <= 28; i++) {
            const t = i / 28;
            const x = x0 + (x1 - x0) * t;
            const y = yTop + 50 * Math.sin(Math.PI * t) + 15;
            d += (i ? 'L' : 'M') + n(x) + ' ' + n(y) + ' ';
          }
          s += `<path d="${d}" fill="none" stroke="#6a5a48" stroke-width="2" stroke-opacity="0.6"/>`;
          for (const t of bulbs) {
            const x = x0 + (x1 - x0) * t;
            const y = yTop + 50 * Math.sin(Math.PI * t) + 15 + 8;
            s += circle(x, y, 9, '#fff0c0', 'fill-opacity="0.8"') + circle(x, y, 26, '#ffe6a0', 'fill-opacity="0.18"');
          }
          return s;
        },
      },
      {
        z: Z_WALL,
        draw(c, z) {
          // Solid slatted parapet in light wood, cap rail, posts and planters on top.
          const fy = c.Y(0, z);
          const ry = c.Y(RAIL, z);
          let s = rect(-100, ry, W + 200, fy - ry + 6, '#dcc79e');
          for (const y of slatZs) {
            const sy = c.Y(y, z);
            s += rect(-100, sy, W + 200, Math.max(1.5, c.S(0.012, z)), '#a98a5e', 'fill-opacity="0.55"');
          }
          for (let x = -9; x <= 9; x += 1.6) {
            const p = c.box(x, 0, 0.12, RAIL + 0.06, z);
            if (c.vis(p)) s += rect(p.x, p.y, p.w, p.h, '#c9ae80');
          }
          s += rect(-100, ry - c.S(0.07, z), W + 200, c.S(0.08, z), '#ede0c0');
          [-4.2, -2.4, -0.2, 2.3, 4.4].forEach((x, i) => {
            const pl = c.box(x, RAIL + 0.01, 0.6, 0.18, z);
            if (!c.vis(pl, 200)) return;
            s += rect(pl.x, pl.y, pl.w, pl.h, '#b89a6c');
            s += drawPlant(c, z, x, shrubs[i], 0, 0, '#000', 1, RAIL + 0.15);
          });
          return s;
        },
      },
      {
        z: Z_WALL - 0.02,
        blur: 3,
        draw(c) {
          return (
            drawFloorBase(c, '#d9bd93', '#c3a477') +
            drawFloorLines(c, { pitch: 0.3, color: '#8a6c44', alpha: 0.38, width: 2, seamsZ: [4.0, 3.2, 2.6, 2.1, 1.7, 1.4, 1.15, 0.95], seamAlpha: 0.2 }) +
            c.pool(640 - c.camX * 40, c.Y(0, 3.5), 520, 80, '#fff4d8', 0.28)
          );
        },
      },
      {
        z: 3.4,
        draw(c, z) {
          // Pergola post on the right, olive tree in a pot on the left.
          const post = c.box(1.5, 0, 0.18, 2.4, z);
          const beam = c.box(0, 2.1, 16, 0.14, z);
          let s = rect(post.x, post.y, post.w, post.h, '#e3cfa8');
          s += rect(post.x, post.y, post.w * 0.3, post.h, '#b9a07a', 'fill-opacity="0.5"');
          s += rect(beam.x, beam.y, beam.w, beam.h, '#d3bc92', 'fill-opacity="0.9"');
          const olx = -2.2;
          const potB = c.box(olx, 0, 0.55, 0.5, z);
          s += rect(potB.x, potB.y, potB.w, potB.h, '#b98a64', `rx="${n(potB.w * 0.1)}"`);
          const tx = c.X(olx, z);
          s += rect(tx - c.S(0.03, z), c.Y(1.1, z), c.S(0.06, z), c.S(0.6, z), '#7a634a');
          s += drawPlant(c, z, olx, olive, 0, 0, '#000', 0.7, 0.55);
          return s;
        },
      },
      {
        z: 2.2,
        draw(c, z) {
          // Low lounge cushion on the left, a side table on the right.
          const cu = c.box(-2.6, 0, 1.3, 0.38, z);
          const cb = c.box(-2.6, 0.3, 1.3, 0.45, z);
          let s = rect(cb.x, cb.y, cb.w, cb.h, '#e5dccb', `rx="${n(cb.h * 0.2)}"`);
          s += rect(cu.x, cu.y, cu.w, cu.h, '#d6c8ae', `rx="${n(cu.h * 0.2)}"`);
          const tb = c.box(2.5, 0, 0.5, 0.5, z);
          s += rect(tb.x, tb.y, tb.w, tb.h, '#c9ae80', `rx="${n(tb.w * 0.5)}"`);
          return s;
        },
      },
      {
        z: 1.3,
        draw(c, z) {
          return drawPlant(c, z, -1.25, nearL, 0, 0, '#000', 1, -0.7) + drawPlant(c, z, 1.3, nearR, 0, 0, '#000', 1, -0.7);
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Studio 4: nightclub (dark violet and teal, neon tubes, bokeh, stage edge)
// ---------------------------------------------------------------------------

function nightclubScene() {
  const rng = mulberry32(0x91c7);
  const palette = ['#b43fd6', '#2fc8c0', '#e0449a', '#4a6cf0'];
  const bokehFar = makeBokeh(rng, 22, 7, [0.4, 2.8], [0.07, 0.17], palette, [0.12, 0.3]);
  const bokehMid = makeBokeh(rng, 14, 4.2, [0.3, 2.0], [0.07, 0.18], palette, [0.08, 0.2]);
  const bokehNear = makeBokeh(rng, 8, 3, [0.1, 1.6], [0.07, 0.17], ['#b43fd6', '#2fc8c0', '#e0449a'], [0.06, 0.14]);
  // Neon tubes on the back wall: world coordinates in the wall plane.
  const tubes = [
    { p: [[-5.4, 0.8], [-5.4, 2.4]], color: '#2fc8c0' },
    { p: [[-4.2, 2.3], [-3.0, 1.0]], color: '#e0449a' },
    { p: [[-4.0, 1.0], [-3.0, 2.3]], color: '#b43fd6' },
    { p: [[-2.8, 2.45], [2.8, 2.45]], color: '#2fc8c0' },
    { p: [[0, 0.9], [0, 2.1]], color: '#4a6cf0' },
    { p: [[3.0, 1.0], [4.2, 2.3]], color: '#e0449a' },
    { p: [[3.0, 2.3], [4.0, 1.0]], color: '#2fc8c0' },
    { p: [[5.4, 0.8], [5.4, 2.4]], color: '#b43fd6' },
    { p: [[6.6, 0.9], [6.6, 2.3]], color: '#2fc8c0' },
    { p: [[-6.6, 0.9], [-6.6, 2.3]], color: '#e0449a' },
  ];
  const beams = [-3.6, -1.9, 1.9, 3.6, 0.1].map((x, i) => ({ x, color: palette[i % palette.length], tilt: (i % 2 ? 1 : -1) * 0.35 }));

  const neonStroke = (c, z, pts, color, w, closed) => {
    const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${n(c.X(x, z))} ${n(c.Y(y, z))}`).join(' ') + (closed ? ' Z' : '');
    const wp = Math.max(2, c.S(w, z));
    return (
      `<path d="${d}" fill="none" stroke="${color}" stroke-opacity="0.12" stroke-width="${n(wp * 9)}" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<path d="${d}" fill="none" stroke="${color}" stroke-opacity="0.25" stroke-width="${n(wp * 4)}" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<path d="${d}" fill="none" stroke="${mix(color, '#ffffff', 0.35)}" stroke-opacity="0.85" stroke-width="${n(wp)}" stroke-linecap="round" stroke-linejoin="round"/>`
    );
  };

  return {
    id: 'nightclub',
    tone: { sat: 0.92, flat: '#2a1f44', flatA: 0.32, vig: 0.5, tint: '#7a3fd0', tintA: 0.04 },
    layers: [
      {
        z: Z_WALL,
        draw(c) {
          return (
            rect(-200, -200, W + 400, H + 400, c.lin(0, 0, 0, 480, [[0, '#120a26'], [1, '#26123f']])) +
            c.pool(W / 2 - c.camX * 60, 330, 600, 260, '#2a6a80', 0.25) +
            c.pool(160 - c.camX * 80, 240, 340, 280, '#8a2a9a', 0.28) +
            c.pool(1120 - c.camX * 80, 240, 340, 280, '#8a2a9a', 0.22)
          );
        },
      },
      {
        z: Z_WALL - 0.01,
        draw(c, z) {
          let s = '';
          for (const t of tubes) s += neonStroke(c, z, t.p, t.color, 0.035, false);
          // Ring on the left and a triangle on the right so different pieces sit behind the centre per seat.
          const ring = [];
          for (let i = 0; i < 40; i++) ring.push([-1.5 + 0.55 * Math.cos((i / 40) * 2 * Math.PI), 1.7 + 0.55 * Math.sin((i / 40) * 2 * Math.PI)]);
          s += neonStroke(c, z, ring, '#e0449a', 0.035, true);
          s += neonStroke(c, z, [[1.1, 1.2], [1.9, 1.2], [1.5, 2.0]], '#2fc8c0', 0.035, true);
          // Speaker stacks.
          for (const x of [-3.9, 4.0]) {
            const sp = c.box(x, 0.5, 0.9, 1.7, z);
            if (!c.vis(sp, 100)) continue;
            s += rect(sp.x, sp.y, sp.w, sp.h, '#0e0a18');
            for (const yy of [0.75, 1.35, 1.95]) s += circle(sp.x + sp.w / 2, c.Y(yy, z), c.S(0.24, z), '#1d1530');
          }
          return s;
        },
      },
      {
        z: Z_WALL - 0.02,
        blur: 3,
        draw(c) {
          let s = drawFloorBase(c, '#150c26', '#0b0714');
          s += drawFloorLines(c, { pitch: 0.9, color: '#6a3fb0', alpha: 0.12, width: 2, seamsZ: [3.3, 2.5, 1.9, 1.5, 1.2, 1.0], seamAlpha: 0.1 });
          // Neon reflections on the glossy floor.
          for (const t of tubes) {
            const x = c.X((t.p[0][0] + t.p[1][0]) / 2, 3.2);
            s += `<ellipse cx="${n(x)}" cy="${n(580)}" rx="34" ry="150" fill="${t.color}" fill-opacity="0.2"/>`;
          }
          s += c.pool(W / 2 - c.camX * 30, 640, 560, 70, '#3a8aa0', 0.18);
          return s;
        },
      },
      { z: 6, draw: (c, z) => drawBokeh(c, z, bokehFar) },
      {
        z: 4.0,
        draw(c, z) {
          // Truss with lamps and faint light beams.
          const ty = c.Y(2.25, z);
          let s = '';
          for (const b of beams) {
            const x = c.X(b.x, z);
            const spread = c.S(0.7, z);
            const shift = c.S(b.tilt * 2.2, z);
            s += poly(
              [[x, ty + 6], [x + shift - spread, ty + c.S(2.4, z)], [x + shift + spread, ty + c.S(2.4, z)]],
              c.lin(0, ty, 0, ty + c.S(2.4, z), [[0, b.color, 0.28], [1, b.color, 0]]),
            );
          }
          s += rect(-100, ty - 5, W + 200, 10, '#17102a');
          for (const b of beams) s += circle(c.X(b.x, z), ty + 8, 8, mix(b.color, '#ffffff', 0.4), 'fill-opacity="0.9"');
          return s;
        },
      },
      {
        z: 3.9,
        draw(c, z) {
          // DJ booth on the right and a microphone stand on the left, both on the stage.
          const bx = 2.7;
          const desk = c.box(bx, 0.35, 1.7, 0.85, z);
          let s = rect(desk.x, desk.y, desk.w, desk.h, '#0f0a1c');
          s += rect(desk.x, desk.y, desk.w, Math.max(2, c.S(0.03, z)), '#e0449a', 'fill-opacity="0.8"');
          s += rect(desk.x + desk.w * 0.12, desk.y + desk.h * 0.3, desk.w * 0.76, desk.h * 0.12, '#2fc8c0', 'fill-opacity="0.5"');
          const mx = c.X(-2.7, z);
          s += line(mx, c.Y(0.35, z), mx, c.Y(1.45, z), '#0d0916', Math.max(2, c.S(0.025, z)));
          s += circle(mx, c.Y(1.5, z), c.S(0.05, z), '#0d0916');
          return s;
        },
      },
      {
        z: 4.0,
        draw(c, z) {
          // Stage: lit top surface, glowing edge and front face.
          const h = 0.35;
          const wallY = c.Y(h, Z_WALL);
          const topY = c.Y(h, z);
          const botY = c.Y(0, z);
          let s = rect(-100, wallY, W + 200, topY - wallY, c.lin(0, wallY, 0, topY, [[0, '#1c1033'], [1, '#33224f']]));
          s += rect(-100, topY, W + 200, botY - topY, c.lin(0, topY, 0, botY, [[0, '#2a1a44'], [1, '#120a22']]));
          s += rect(-100, topY - 3, W + 200, 7, '#2fc8c0', 'fill-opacity="0.85"');
          s += rect(-100, topY - 16, W + 200, 28, '#2fc8c0', 'fill-opacity="0.16"');
          for (let x = -7; x <= 7; x += 1.2) {
            const px = c.X(x, z);
            s += line(px, topY + 8, px, botY, '#0c0718', 3, 'stroke-opacity="0.6"');
          }
          s += rect(-100, botY - 2, W + 200, 5, '#e0449a', 'fill-opacity="0.35"');
          return s;
        },
      },
      { z: 2.5, draw: (c, z) => drawBokeh(c, z, bokehMid) },
      { z: 1.5, draw: (c, z) => drawBokeh(c, z, bokehNear) },
    ],
  };
}

// ---------------------------------------------------------------------------
// Studio 5: gallery (off-white walls, framed abstract pictures, spots, grey floor)
// ---------------------------------------------------------------------------

function galleryScene() {
  const rng = mulberry32(0x6a11e7);
  const muted = ['#c7765a', '#d9b36a', '#8fa58a', '#3f5370', '#e0b8a8', '#2f3a40', '#b8b0a0'];
  const makeArt = (x, y, w, h, frame) => {
    const shapes = [];
    const bg = pick(rng, ['#e9e1d0', '#d8dfdc', '#e8d3c6', '#cfd6df', '#2f3a40']);
    for (let i = 0; i < 4; i++) {
      const kind = pick(rng, ['circle', 'rect', 'arc', 'stripe']);
      shapes.push({ kind, u: range(rng, 0.2, 0.8), v: range(rng, 0.2, 0.8), s: range(rng, 0.15, 0.32), color: pick(rng, muted) });
    }
    return { x, y, w, h, frame, bg, shapes };
  };
  const arts = [
    makeArt(-5.3, 0.9, 1.2, 1.5, '#222426'),
    makeArt(-3.4, 1.1, 1.5, 1.0, '#c9c4b8'),
    makeArt(-1.5, 0.8, 0.9, 1.4, '#222426'),
    makeArt(1.5, 1.0, 1.4, 1.0, '#222426'),
    makeArt(3.6, 0.8, 1.0, 1.4, '#c9c4b8'),
    makeArt(5.3, 1.2, 1.1, 0.8, '#222426'),
  ];
  const spots = [-5.3, -3.4, -1.5, 0.0, 1.5, 3.6, 5.3];
  const blob = [];
  for (let i = 0; i < 5; i++) blob.push({ dx: range(rng, -0.12, 0.12), dy: i * 0.17, r: range(rng, 0.14, 0.24) });

  return {
    id: 'gallery',
    tone: { sat: 0.8, flat: '#c9ccd0', flatA: 0.26, vig: 0.22, tint: '#dfe8f4', tintA: 0.05 },
    layers: [
      {
        z: Z_WALL,
        draw(c) {
          return (
            rect(-200, -200, W + 400, H + 400, c.lin(0, 0, 0, 480, [[0, '#cfd0d0'], [0.5, '#e6e4de'], [1, '#d8d6d0']])) +
            rect(-100, c.Y(0.14, Z_WALL), W + 200, c.S(0.14, Z_WALL), '#bdbbb6')
          );
        },
      },
      {
        z: Z_WALL - 0.01,
        draw(c, z) {
          let s = '';
          for (const x of spots) {
            s += c.pool(c.X(x, z), c.Y(1.5, z), c.S(1.1, z), c.S(1.35, z), '#ffffff', 0.55);
          }
          for (const a of arts) {
            const r = c.box(a.x, a.y, a.w, a.h, z);
            if (!c.vis(r, 100)) continue;
            const fw = Math.max(3, c.S(0.04, z));
            const mat = c.S(0.07, z);
            s += rect(r.x + 6, r.y + 8, r.w, r.h, '#8a8782', 'fill-opacity="0.25"');
            s += rect(r.x, r.y, r.w, r.h, a.frame);
            s += rect(r.x + fw, r.y + fw, r.w - fw * 2, r.h - fw * 2, '#f4f2ec');
            const ix = r.x + fw + mat;
            const iy = r.y + fw + mat;
            const iw = r.w - 2 * (fw + mat);
            const ih = r.h - 2 * (fw + mat);
            s += rect(ix, iy, iw, ih, a.bg);
            for (const sh of a.shapes) {
              const cx = ix + sh.u * iw;
              const cy = iy + sh.v * ih;
              const m = Math.min(iw, ih) * sh.s;
              const lim = Math.min(cx - ix, ix + iw - cx, cy - iy, iy + ih - cy);
              const rr = Math.min(m, lim);
              if (sh.kind === 'circle') s += circle(cx, cy, rr, sh.color, 'fill-opacity="0.85"');
              else if (sh.kind === 'rect') s += rect(cx - rr, cy - rr * 0.7, rr * 2, rr * 1.4, sh.color, 'fill-opacity="0.85"');
              else if (sh.kind === 'arc') s += `<path d="M${n(cx - rr)} ${n(cy)} A${n(rr)} ${n(rr)} 0 0 1 ${n(cx + rr)} ${n(cy)}" fill="none" stroke="${sh.color}" stroke-width="${n(rr * 0.4)}"/>`;
              else s += rect(ix, cy - rr * 0.15, iw, rr * 0.3, sh.color, 'fill-opacity="0.8"');
            }
          }
          // Small label plaque at the centre.
          const pl = c.box(0, 1.15, 0.2, 0.12, z);
          s += rect(pl.x, pl.y, pl.w, pl.h, '#f6f4ee', 'stroke="#c4c1ba" stroke-width="1"');
          return s;
        },
      },
      {
        z: Z_WALL - 0.02,
        blur: 3,
        draw(c) {
          const ty = c.Y(2.52, 4.4);
          let s = rect(-100, ty, W + 200, c.S(0.06, 4.4), '#2a2c2e');
          for (const x of spots) {
            const px = c.X(x, 4.4);
            const cy = c.Y(2.52, 4.4);
            const bw = c.S(0.45, 4.4);
            const ex = c.S(0.55, 4.4);
            s += poly(
              [[px, cy + 4], [px - ex, c.Y(0.6, 4.4)], [px + ex, c.Y(0.6, 4.4)]],
              c.lin(0, cy, 0, c.Y(0.6, 4.4), [[0, '#ffffff', 0.22], [1, '#ffffff', 0]]),
            );
            s += rect(px - bw * 0.15, cy - 2, bw * 0.3, c.S(0.12, 4.4), '#1b1c1d');
          }
          return s;
        },
      },
      {
        z: Z_WALL - 0.03,
        blur: 3,
        draw(c) {
          // Polished grey floor: base, big tiles, soft reflected light.
          const fy = c.Y(0, Z_WALL);
          return (
            drawFloorBase(c, '#aeb1b5', '#8f9296') +
            drawFloorLines(c, { pitch: 1.2, color: '#6e7175', alpha: 0.35, width: 2, seamsZ: [4.0, 3.2, 2.5, 1.9, 1.4, 1.05], seamAlpha: 0.28 }) +
            c.pool(640 - c.camX * 60, fy + 60, 620, 90, '#ffffff', 0.35) +
            rect(-100, fy - 2, W + 200, 6, '#7b7e82', 'fill-opacity="0.5"')
          );
        },
      },
      {
        z: 3.1,
        draw(c, z) {
          // Pedestal with a stacked stone sculpture on the right.
          const px = 2.9;
          const pl = c.box(px, 0, 0.55, 1.0, z);
          let s = rect(pl.x + 8, pl.y + pl.h - 6, pl.w, 12, '#6a6c70', 'fill-opacity="0.3"');
          s += rect(pl.x, pl.y, pl.w, pl.h, '#eceae4');
          s += rect(pl.x + pl.w * 0.78, pl.y, pl.w * 0.22, pl.h, '#cfcdc6');
          blob.forEach((b, i) => {
            s += circle(c.X(px + b.dx, z), c.Y(1.05 + b.dy + b.r, z), c.S(b.r, z), mix('#8f8a80', '#c9c1b3', i / 4));
          });
          return s;
        },
      },
      {
        z: 2.8,
        draw(c, z) {
          // Low black bench on the left.
          const bn = c.box(-2.7, 0.0, 1.7, 0.42, z);
          const legs = c.box(-2.7, 0, 1.55, 0.06, z);
          return rect(bn.x, bn.y, bn.w, bn.h, '#2a2b2e', `rx="${n(bn.h * 0.15)}"`) + rect(legs.x, legs.y + legs.h, legs.w, 4, '#000000', 'fill-opacity="0.2"');
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Render one seat of one studio to an SVG string
// ---------------------------------------------------------------------------

const SCENES = [loftScene(), libraryScene(), terraceScene(), nightclubScene(), galleryScene()];

function renderSvg(scene, seat) {
  const c = makeContext(seat);
  const filters = new Map();
  const filterFor = (sigma) => {
    const key = sigma.toFixed(1);
    if (!filters.has(key)) {
      filters.set(
        key,
        `<filter id="b${key.replace('.', '_')}" filterUnits="userSpaceOnUse" x="-300" y="-300" width="${W + 600}" height="${H + 600}"><feGaussianBlur stdDeviation="${key}"/><feColorMatrix type="saturate" values="${scene.tone.sat}"/></filter>`,
      );
    }
    return `url(#b${key.replace('.', '_')})`;
  };
  const order = scene.layers.map((l, i) => ({ l, i })).sort((a, b) => b.l.z - a.l.z || a.i - b.i);
  let body = '';
  for (const { l } of order) {
    const sigma = Math.max(1.5, Math.min(9, l.blur ?? BLUR_K * F * Math.abs(1 / l.z - 1 / Z_FOCUS)));
    body += `<g filter="${filterFor(sigma)}">${l.draw(c, l.z)}</g>`;
  }
  const t = scene.tone;
  const flat = c.pool(W / 2, 440, 470, 330, t.flat, t.flatA);
  const vigId = c.uid();
  c.defs.push(
    `<radialGradient id="${vigId}" gradientUnits="userSpaceOnUse" cx="640" cy="400" r="820"><stop offset="0.45" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="${t.vig}"/></radialGradient>`,
  );
  const overlay = flat + rect(0, 0, W, H, `url(#${vigId})`) + rect(0, 0, W, H, t.tint, `fill-opacity="${t.tintA}"`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs>${[...filters.values()].join('')}${c.defs.join('')}</defs><rect width="${W}" height="${H}" fill="#000"/>${body}${overlay}</svg>`;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

function encode(png, outFile, scaleTo) {
  const args = ['-y', '-loglevel', 'error', '-i', 'pipe:0'];
  if (scaleTo) args.push('-vf', `scale=${scaleTo[0]}:${scaleTo[1]}:flags=lanczos`);
  args.push('-c:v', 'libwebp', '-quality', String(WEBP_QUALITY), '-compression_level', '6', outFile);
  execFileSync('ffmpeg', args, { input: png });
}

async function main() {
  const started = Date.now();
  const browser = await chromium.launch();
  let fullBytes = 0;
  let thumbBytes = 0;
  let count = 0;
  try {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    for (const scene of SCENES) {
      const dir = path.join(OUT_DIR, scene.id);
      mkdirSync(dir, { recursive: true });
      for (let seat = 0; seat < SEATS; seat++) {
        const svg = renderSvg(scene, seat);
        await page.setContent(`<!doctype html><html><body style="margin:0;background:#000">${svg}</body></html>`);
        const png = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: W, height: H } });
        const full = path.join(dir, `${seat}.webp`);
        const thumb = path.join(dir, `thumb-${seat}.webp`);
        encode(png, full);
        encode(png, thumb, [THUMB_W, THUMB_H]);
        fullBytes += statSync(full).size;
        thumbBytes += statSync(thumb).size;
        count++;
      }
    }
  } finally {
    await browser.close();
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `studios: ${count} pictures (${SCENES.map((s) => s.id).join(', ')}), full ${(fullBytes / 1024).toFixed(0)} KB (avg ${(fullBytes / count / 1024).toFixed(1)} KB), thumbs ${(thumbBytes / 1024).toFixed(0)} KB, ${secs}s -> ${path.relative(process.cwd(), OUT_DIR)}`,
  );
}

await main();
