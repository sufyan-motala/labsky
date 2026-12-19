// Run constellations on screen (logic: constellation.ts). Dots are glow sprites appended to the shared glow buffer
// and lines are segments appended to the orbit-trail line buffer, so they cost no extra draw call. Both buffers are
// grown ONCE, the first time a tool-tagged event arrives; a sky that never sees one keeps today's buffers byte for byte.
import { BufferAttribute, Color, DynamicDrawUsage } from 'three';
import type { UniverseState } from './types.ts';
import { MAX_CONST, MAX_NODES, fadeOf, liveCount, observeState, pop, tick, trackerFor } from './constellation.ts';
import type { Tracker } from './constellation.ts';
import { TOOLS, TOOL_HUE } from './tool-colors.ts';
import { dimOf } from './focus.ts';

/** Extra glow sprites (one per node) and line vertices (two per segment) the constellations own. */
const CN_GLOW = MAX_CONST * MAX_NODES;
const CN_LINE = MAX_CONST * (MAX_NODES - 1) * 2;
/** Orbit rate round the agent (rad/s: one turn in ~1 min), the shape's radius in screen px (x wpp) and a dot's size in px. */
const ROT = 0.1;
const RADIUS_PX = 46;
const DOT_PX = 7;
/** Line brightness relative to a dot. */
const LINE_K = 0.55;

export interface ConstState {
  tr: Tracker;
  grown: boolean;
  /** First glow slot / first line vertex owned by constellations (the old buffers' lengths). */
  glowBase: number;
  lineBase: number;
  /** Linear rgb per tool class (TOOLS order). */
  rgb: Float32Array;
}

export function makeConstState(key: object, fadeS: number): ConstState {
  const rgb = new Float32Array(TOOLS.length * 3);
  const c = new Color();
  TOOLS.forEach((t, i) => {
    c.set(TOOL_HUE[t]);
    rgb[i * 3] = c.r;
    rgb[i * 3 + 1] = c.g;
    rgb[i * 3 + 2] = c.b;
  });
  return { tr: trackerFor(key, fadeS), grown: false, glowBase: 0, lineBase: 0, rgb };
}

function grown(old: Float32Array, len: number): Float32Array {
  const a = new Float32Array(len);
  a.set(old);
  return a;
}

/** Swaps in larger glow and trail buffers (old contents kept) and frees the old GPU copies. Once per universe. */
function grow(uni: UniverseState): void {
  const cn = uni.cn;
  cn.glowBase = uni.glowSize.length;
  uni.glowPos = grown(uni.glowPos, (cn.glowBase + CN_GLOW) * 3);
  uni.glowCol = grown(uni.glowCol, (cn.glowBase + CN_GLOW) * 3);
  uni.glowSize = grown(uni.glowSize, cn.glowBase + CN_GLOW);
  const g = uni.glowGeo;
  g.setAttribute('position', new BufferAttribute(uni.glowPos, 3).setUsage(DynamicDrawUsage));
  g.setAttribute('color', new BufferAttribute(uni.glowCol, 3).setUsage(DynamicDrawUsage));
  g.setAttribute('size', new BufferAttribute(uni.glowSize, 1).setUsage(DynamicDrawUsage));
  g.dispose();
  cn.lineBase = uni.trailIdx.length * uni.q.trailSegs * 2;
  uni.trailPos = grown(uni.trailPos, (cn.lineBase + CN_LINE) * 3);
  uni.trailCol = grown(uni.trailCol, (cn.lineBase + CN_LINE) * 3);
  const t = uni.trailGeo;
  t.setAttribute('position', new BufferAttribute(uni.trailPos, 3).setUsage(DynamicDrawUsage));
  t.setAttribute('color', new BufferAttribute(uni.trailCol, 3).setUsage(DynamicDrawUsage));
  t.dispose();
  t.setDrawRange(0, cn.lineBase);
  cn.grown = true;
}

/** Hide a slot's dots (size 0), once, when its shape is gone. */
function clearSlot(uni: UniverseState, j: number): void {
  const base = uni.cn.glowBase + j * MAX_NODES;
  for (let i = 0; i < MAX_NODES; i++) uni.glowSize[base + i] = 0;
}

/** Per frame, after the glow slots of everything else: end/expire runs, then write dots and lines. No allocation. */
export function stepConstellations(uni: UniverseState, dt: number): void {
  const cn = uni.cn;
  const tr = cn.tr;
  if (tr.fadeS <= 0) return;
  if (!cn.grown) {
    if (liveCount(tr) === 0) {
      tick(tr, dt);
      return;
    }
    grow(uni);
  }
  const B = uni.bodies;
  for (let j = 0; j < MAX_CONST; j++) {
    const s = tr.slots[j];
    if (!s.used || !s.live) continue;
    const bi = uni.byId.get(s.actor);
    observeState(tr, s, bi === undefined ? -1 : (B[bi].e.metrics?.state ?? 0));
  }
  tick(tr, dt);
  const gp = uni.glowPos;
  const gc = uni.glowCol;
  const gs = uni.glowSize;
  const lp = uni.trailPos;
  const lc = uni.trailCol;
  const rgb = cn.rgb;
  const dotSize = Math.max(0.06, DOT_PX * uni.wpp);
  let lv = 0;
  for (let j = 0; j < MAX_CONST; j++) {
    const s = tr.slots[j];
    const bi = s.used ? uni.byId.get(s.actor) : undefined;
    if (bi === undefined) {
      if (s.drawn) {
        clearSlot(uni, j);
        s.drawn = false;
      }
      continue;
    }
    const body = B[bi];
    const fade = fadeOf(tr, s) * dimOf(uni, bi);
    const R = Math.max(body.size * 4, RADIUS_PX * uni.wpp);
    const ang = tr.now * ROT + (s.seed % 628) / 100;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const tilt = 0.3 + ((s.seed >>> 8) % 100) * 0.006;
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    const ox = body.pos.x;
    const oy = body.pos.y;
    const oz = body.pos.z;
    const base = cn.glowBase + j * MAX_NODES;
    for (let i = 0; i < s.n; i++) {
      const y1 = s.y[i] * ct - s.z[i] * st;
      const z1 = s.y[i] * st + s.z[i] * ct;
      const o = (base + i) * 3;
      gp[o] = ox + R * (s.x[i] * ca + z1 * sa);
      gp[o + 1] = oy + R * y1;
      gp[o + 2] = oz + R * (z1 * ca - s.x[i] * sa);
      const p = pop(tr.now - s.at[i]);
      const k = s.cls[i] * 3;
      const inten = 0.9 * fade * (1 + 1.6 * p);
      gc[o] = rgb[k] * inten;
      gc[o + 1] = rgb[k + 1] * inten;
      gc[o + 2] = rgb[k + 2] * inten;
      gs[base + i] = fade > 0 ? dotSize * (1 + 0.8 * p) : 0;
      if (i > 0) {
        const q = (base + i - 1) * 3;
        const a = (cn.lineBase + lv) * 3;
        const kp = s.cls[i - 1] * 3;
        const f0 = LINE_K * fade;
        const f1 = f0 * (1 + p);
        lp[a] = gp[q];
        lp[a + 1] = gp[q + 1];
        lp[a + 2] = gp[q + 2];
        lc[a] = rgb[kp] * f0;
        lc[a + 1] = rgb[kp + 1] * f0;
        lc[a + 2] = rgb[kp + 2] * f0;
        lp[a + 3] = gp[o];
        lp[a + 4] = gp[o + 1];
        lp[a + 5] = gp[o + 2];
        lc[a + 3] = rgb[k] * f1;
        lc[a + 4] = rgb[k + 1] * f1;
        lc[a + 5] = rgb[k + 2] * f1;
        lv += 2;
      }
    }
    for (let i = s.n; i < MAX_NODES; i++) gs[base + i] = 0;
    s.ang = ang;
    if (s.n > 0) {
      const o = (base + s.n - 1) * 3;
      s.px = gp[o];
      s.py = gp[o + 1];
      s.pz = gp[o + 2];
    }
    s.drawn = true;
  }
  uni.trailGeo.setDrawRange(0, cn.lineBase + lv);
}

/** ?debug dump: one line per live shape (allocates; debug only). */
export function describeConstellations(uni: UniverseState): object[] {
  const tr = uni.cn.tr;
  const out: object[] = [];
  for (const s of tr.slots) {
    if (!s.used) continue;
    out.push({
      actor: s.actor,
      n: s.n,
      live: s.live,
      fade: +fadeOf(tr, s).toFixed(3),
      ang: +s.ang.toFixed(3),
      classes: Array.from(s.cls.subarray(0, s.n), (k) => TOOLS[k][0]).join(''),
      tip: [s.px, s.py, s.pz].map((v) => +v.toFixed(2)),
    });
  }
  return out;
}
