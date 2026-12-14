// Render-quality tiers 0..3, the capability guess and the runtime governor. Everything here is pure (no DOM, no
// three.js) so node:test can drive it; scene/index.ts applies the numbers.
//
// Tier 0 is exactly the original look and cost (the Pentium N3700 / HD 405 kiosk baseline). Higher tiers spend
// GPU headroom on real fidelity: sharper pixels, smoother edges, denser dust and stars, finer curves.

export type Tier = 0 | 1 | 2 | 3;
export const MAX_TIER: Tier = 3;

export interface TierSpec {
  /** devicePixelRatio ceiling (CSS px -> drawing-buffer px). */
  prCap: number;
  /** Render at least this ratio even on a 1x display (supersampling: the cheap-AA route for points). */
  prMin: number;
  /** MSAA samples on the composer targets (smooth mesh/line edges). 0 = off. */
  msaa: number;
  /** Bloom buffer size as a fraction of the drawing buffer (0.5 = the original half-res bloom). */
  bloom: number;
  dust: number; // galaxy / core dust budget multiplier
  stars: number; // backdrop starfield multiplier
  wan: number; // WAN stream point count
  edgeSegs: number;
  trailSegs: number;
  sun: [number, number];
  ring: number;
  downloads: number;
  packets: number;
  /** Fraction of the previous (smoothed) dt kept each frame (0 = raw dt, as today). Hides vsync / GC jitter in camera moves. */
  dtSmooth: number;
}

export const TIERS: readonly TierSpec[] = [
  { prCap: 1.5, prMin: 0, msaa: 0, bloom: 0.5, dust: 1, stars: 1, wan: 700, edgeSegs: 18, trailSegs: 64, sun: [32, 16], ring: 128, downloads: 220, packets: 900, dtSmooth: 0 },
  { prCap: 1.5, prMin: 0, msaa: 0, bloom: 0.5, dust: 1.5, stars: 1.5, wan: 1000, edgeSegs: 24, trailSegs: 96, sun: [48, 24], ring: 160, downloads: 300, packets: 1200, dtSmooth: 0 },
  { prCap: 2, prMin: 1, msaa: 2, bloom: 0.75, dust: 2, stars: 2, wan: 1400, edgeSegs: 32, trailSegs: 128, sun: [64, 32], ring: 192, downloads: 400, packets: 1600, dtSmooth: 0.7 },
  { prCap: 2, prMin: 1.25, msaa: 4, bloom: 1, dust: 3, stars: 3, wan: 2000, edgeSegs: 40, trailSegs: 160, sun: [96, 48], ring: 256, downloads: 520, packets: 2200, dtSmooth: 0.8 },
];

export function clampTier(n: number): Tier {
  return Math.max(0, Math.min(MAX_TIER, Math.round(n))) as Tier;
}

/** Pixel ratio for a tier on a screen with the given devicePixelRatio. */
export function pixelRatio(tier: Tier, dpr: number): number {
  const t = TIERS[tier];
  return Math.min(t.prCap, Math.max(dpr || 1, t.prMin));
}

// ------------------------------------------------------------------ selection

export interface Caps {
  renderer: string; // UNMASKED_RENDERER_WEBGL ('' when unknown)
  dpr: number;
  deviceMemory?: number; // GB, navigator.deviceMemory (Chromium only)
  cores?: number; // navigator.hardwareConcurrency
  width?: number; // CSS px of the viewport
  height?: number;
}

/** First guess from the GPU string: conservative for anything old or unknown. */
export function guessFromRenderer(renderer: string): Tier {
  const r = renderer.toLowerCase();
  if (!r || /swiftshader|llvmpipe|softpipe|software|basic render|microsoft/.test(r)) return 0;
  if (/apple/.test(r)) return /apple m\d|apple gpu.*(pro|max|ultra)/.test(r) ? 3 : 2;
  if (/nvidia|geforce|quadro|rtx|gtx|radeon rx|radeon pro|rx \d{3,4}/.test(r)) return 3;
  if (/intel/.test(r)) {
    if (/\barc\b/.test(r)) return 3;
    if (/iris/.test(r)) return /xe|plus|pro/.test(r) ? 2 : 1;
    if (/uhd graphics 7\d\d|xe graphics/.test(r)) return 2;
    return 0; // HD / UHD 4xx-6xx, BSW and friends: the reference kiosk class
  }
  if (/adreno/.test(r)) return /adreno \(?tm\)? ?[6-9]\d\d/.test(r) ? 2 : 1;
  if (/mali|powervr|videocore|v3d/.test(r)) return 1;
  if (/amd|radeon|ati/.test(r)) return 2; // integrated Vega / Radeon Graphics land here
  return 0;
}

/** Initial tier: renderer guess, pulled down by weak hardware hints and by a very large drawing buffer. */
export function pickTier(c: Caps): Tier {
  let t: number = guessFromRenderer(c.renderer);
  if (c.cores !== undefined && c.cores <= 2) t = Math.min(t, 1);
  if (c.deviceMemory !== undefined && c.deviceMemory <= 2) t = Math.min(t, 1);
  if (c.width && c.height) {
    const px = c.width * c.height * Math.max(1, c.dpr) ** 2;
    if (px > 6e6) t -= 1; // 4K at 1x or large retina: fill rate is the limit
  }
  return clampTier(t);
}

export interface Choice {
  tier: Tier;
  auto: boolean; // governor active
  max: Tier;
}

/** Parses ?q= (0..3 | auto) and ?qmax= (0..3). A fixed ?q disables the governor. */
export function parseChoice(q: string | null, qmax: string | null, picked: Tier, stored: Tier | null): Choice {
  const max = qmax !== null && /^[0-3]$/.test(qmax) ? (Number(qmax) as Tier) : MAX_TIER;
  if (q !== null && /^[0-3]$/.test(q)) return { tier: Math.min(Number(q), MAX_TIER) as Tier, auto: false, max: MAX_TIER };
  const start = stored ?? picked;
  return { tier: clampTier(Math.min(start, max)), auto: true, max };
}

// ------------------------------------------------------------------ governor

export const GOV = {
  windowMs: 5000, // observation window for a step up
  upMinGapMs: 10000, // at least this long between two changes (also the settle time after a step)
  settleMs: 3000, // frames right after a change are ignored (shader compile, geometry rebuild: seen on the kiosk)
  downMinMs: 3000, // minimum data before an immediate step down
  upCostP95: 12, // ms of JS frame work at the 95th percentile: 60 fps with ~30 % headroom on the CPU side
  downIntervalP95: 20, // ms between frames
  downFps: 52,
  retryDownMs: 180000, // after stepping down from tier t, do not return to t for this long
  banAfterDowns: 2, // downs from the same tier before it is banned for the session
  minCostSamples: 30,
  minFrames: 60,
  upSlowFrac: 0.03, // share of frames over 25 ms tolerated before a step up
} as const;

export interface GovState {
  tier: Tier;
  max: Tier;
  since: number; // time of the last tier change
  intervals: [number, number][]; // [time, frame interval ms] since `since + settleMs`
  costs: [number, number][]; // [time, measured frame cost ms]
  downs: number[]; // downs[t] = how many times we dropped from tier t
  retryAt: number[]; // retryAt[t] = earliest time tier t may be tried again
  banned: boolean[];
  evalAt: number; // evaluation is throttled to every 250 ms (sorting windows per frame would cost real CPU)
}

export function newGov(tier: Tier, max: Tier, now: number, banned?: boolean[]): GovState {
  return {
    tier,
    max,
    since: now,
    intervals: [],
    costs: [],
    downs: [0, 0, 0, 0],
    retryAt: [0, 0, 0, 0],
    banned: banned ? banned.slice(0, 4) : [false, false, false, false],
    evalAt: 0,
  };
}

export function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

export type Verdict = 'up' | 'down' | 'hold';

export interface Stats {
  frames: number;
  fps: number;
  p95: number; // interval
  costP95: number;
  costs: number;
}

export function stats(g: GovState, now: number, windowMs: number): Stats {
  const from = now - windowMs;
  const iv = g.intervals.filter((x) => x[0] >= from).map((x) => x[1]);
  const cs = g.costs.filter((x) => x[0] >= from).map((x) => x[1]);
  const mean = iv.length ? iv.reduce((a, b) => a + b, 0) / iv.length : 0;
  return { frames: iv.length, fps: mean ? 1000 / mean : 0, p95: percentile(iv, 0.95), costP95: percentile(cs, 0.95), costs: cs.length };
}

/**
 * Feed one frame: `interval` = ms since the previous frame, `cost` = JS time spent on this frame (optional). Returns the new tier when it changes (state is mutated).
 *
 * Why two signals: on a vsynced display every healthy frame interval is ~16.7 ms, so intervals only prove a
 * client is *failing*. Headroom on the CPU side is the per-frame JS cost; the GPU side is found by trying the next
 * tier and dropping straight back if it does not fit (cooldown + ban keep that rare).
 */
export function governorStep(g: GovState, now: number, interval: number, cost?: number): Tier | null {
  if (interval > 1000) return null; // tab was hidden / throttled: not a performance signal
  if (now - g.since < GOV.settleMs) return null;
  g.intervals.push([now, interval]);
  if (cost !== undefined) g.costs.push([now, cost]);
  const cut = now - GOV.windowMs - 1000;
  while (g.intervals.length && g.intervals[0][0] < cut) g.intervals.shift();
  while (g.costs.length && g.costs[0][0] < cut) g.costs.shift();

  if (now - g.evalAt < 250) return null;
  g.evalAt = now;
  // Down: immediate once there is enough evidence (>= downMinMs of frames).
  const spanMs = g.intervals.length ? now - g.intervals[0][0] : 0;
  if (g.tier > 0 && spanMs >= GOV.downMinMs && g.intervals.length >= 20) {
    const s = stats(g, now, GOV.windowMs);
    if (s.p95 > GOV.downIntervalP95 || s.fps < GOV.downFps) return move(g, now, (g.tier - 1) as Tier, true);
  }
  // Up: a full window, at least upMinGapMs since the last change, real headroom, and the next tier allowed.
  const next = g.tier + 1;
  if (next <= g.max && next <= MAX_TIER && now - g.since >= GOV.upMinGapMs && spanMs >= GOV.windowMs - 250) {
    if (g.banned[next] || now < g.retryAt[next]) return null;
    const s = stats(g, now, GOV.windowMs);
    if (s.frames >= GOV.minFrames && s.costs >= GOV.minCostSamples && s.costP95 < GOV.upCostP95 && s.p95 <= 18.5 && s.fps >= 57 && slowFrac(g, now) < GOV.upSlowFrac)
      return move(g, now, next as Tier, false);
  }
  return null;
}

function slowFrac(g: GovState, now: number): number {
  const from = now - GOV.windowMs;
  let n = 0;
  let slow = 0;
  for (const [t, iv] of g.intervals)
    if (t >= from) {
      n++;
      if (iv > 25) slow++;
    }
  return n ? slow / n : 0;
}

function move(g: GovState, now: number, tier: Tier, down: boolean): Tier {
  if (down) {
    const from = g.tier;
    g.downs[from]++;
    g.retryAt[from] = now + GOV.retryDownMs;
    if (g.downs[from] >= GOV.banAfterDowns) g.banned[from] = true;
  }
  g.tier = tier;
  g.since = now;
  g.intervals = [];
  g.costs = [];
  return tier;
}
