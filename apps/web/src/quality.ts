// Render-quality tiers 0..4, the capability guess and the runtime governor. Everything here is pure (no DOM, no
// three.js) so node:test can drive it; scene/index.ts applies the numbers.
//
// Tier 0 is exactly the original look and cost (the Pentium N3700 / HD 405 kiosk baseline). Higher tiers spend
// GPU headroom on real fidelity: sharper pixels, smoother edges, denser dust and stars, finer curves.
//
// Tier 1 is what the reference kiosk (N3700 / HD 405) held before; tier 2 is the richest step measured to still hold
// ~60 fps there (no MSAA, no pixel-ratio change: only cheap detail); tiers 3 and 4 are for real GPUs.
// Added points are dimmer (see `gainFor`; stars, WAN stream and the sun's corona dust use GAIN_REF): more points make the picture smoother, never brighter.

export type Tier = 0 | 1 | 2 | 3 | 4;
export const MAX_TIER: Tier = 4;

export interface TierSpec {
  /** devicePixelRatio ceiling (CSS px -> drawing-buffer px). */
  prCap: number;
  /** Render at least this ratio even on a 1x display (supersampling: the cheap-AA route for points). */
  prMin: number;
  /** MSAA samples on the composer targets (smooth mesh/line edges). 0 = off. */
  msaa: number;
  /** Bloom buffer size as a fraction of the drawing buffer (0.5 = the original half-res bloom). */
  bloom: number;
  /** UnrealBloom strength. A finer bloom buffer concentrates the same energy into a tighter, hotter halo, so it is turned down. */
  glow: number;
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
  {
    prCap: 1.5,
    prMin: 0,
    msaa: 0,
    bloom: 0.5,
    glow: 0.7,
    dust: 1,
    stars: 1,
    wan: 700,
    edgeSegs: 18,
    trailSegs: 64,
    sun: [32, 16],
    ring: 128,
    downloads: 220,
    packets: 900,
    dtSmooth: 0,
  },
  {
    prCap: 1.5,
    prMin: 0,
    msaa: 0,
    bloom: 0.5,
    glow: 0.7,
    dust: 1.5,
    stars: 1.5,
    wan: 1000,
    edgeSegs: 24,
    trailSegs: 96,
    sun: [48, 24],
    ring: 160,
    downloads: 300,
    packets: 1200,
    dtSmooth: 0,
  },
  {
    prCap: 1.5,
    prMin: 0,
    msaa: 0,
    bloom: 0.6,
    glow: 0.7,
    dust: 1.75,
    stars: 1.75,
    wan: 1200,
    edgeSegs: 32,
    trailSegs: 128,
    sun: [64, 32],
    ring: 192,
    downloads: 300,
    packets: 1200,
    dtSmooth: 0.7,
  },
  {
    prCap: 2,
    prMin: 1,
    msaa: 2,
    bloom: 0.75,
    glow: 0.7,
    dust: 2.5,
    stars: 2.5,
    wan: 1700,
    edgeSegs: 40,
    trailSegs: 144,
    sun: [80, 40],
    ring: 224,
    downloads: 460,
    packets: 1900,
    dtSmooth: 0.75,
  },
  {
    prCap: 2,
    prMin: 1.5,
    msaa: 4,
    bloom: 1,
    glow: 0.78,
    dust: 3.75,
    stars: 3.5,
    wan: 2600,
    edgeSegs: 56,
    trailSegs: 192,
    sun: [128, 64],
    ring: 320,
    downloads: 600,
    packets: 2600,
    dtSmooth: 0.85,
  },
];

/**
 * Per-point intensity for a tier's point multiplier `ratio` (vs tier 0): n times more points, each 1/n^0.8 as bright.
 * The total stays slightly *above* constant (n^0.2) because overlapping soft sprites saturate rather than add, and
 * it keeps the extra detail visible. The cores (sun, agent halos) are meshes/sprites, not points, so they never
 * scale with this: only what is stacked on top of them does.
 */
export function gainFor(ratio: number, ref = 1): number {
  return ratio > ref ? Math.pow(ratio / ref, -0.8) : 1;
}

/** Densities up to tier 1's (1.5x) keep their original brightness, so tiers 0 and 1 look exactly as they always did. */
export const GAIN_REF = 1.5;

/** Worst-case point sprites a tier can draw (many disks, all packets live): the 4 GB-iGPU guard, see the test. */
export const POINT_CAP = 150000;
export const BELT_CAP = 20000; // total asteroid-belt points across all disks
export function pointBudget(t: TierSpec, disks = 60): number {
  const belt = Math.min(Math.round(160 * t.dust) * disks, BELT_CAP);
  return Math.round(
    13000 * t.dust + belt + 2720 * t.dust + 2600 * 1.6 * t.stars + t.wan + t.packets + t.downloads + 2500,
  );
}

export interface Effective {
  pr: number;
  msaa: number;
  bloom: number;
  bytes: number;
}

/** Budget for render targets + drawing buffer. Tier 0 on a 4K 1x screen is ~260 MB already; nothing else may exceed this. */
export const RT_BUDGET = 256e6;

/**
 * Estimated GPU bytes: RGBA16F colour (samples + resolve) + depth (x samples) + the unused-but-allocated second composer
 * target + bloom mip chains (2 x 1/3 + the bright target) at the bloom scale + the 4+4 byte canvas.
 */
export function targetBytes(w: number, h: number, pr: number, msaa: number, bloom: number): number {
  const px = w * h * pr * pr;
  return px * ((msaa + 1) * 8 + Math.max(1, msaa) * 4 + 8 + 13.3 * bloom * bloom + 8);
}

/** The tier's pixel ratio / MSAA / bloom size, degraded (supersampling and MSAA first) until it fits the memory budget. Tier 0 is never touched. */
export function effective(tier: Tier, cssW: number, cssH: number, dpr: number): Effective {
  const t = TIERS[tier];
  let pr = pixelRatio(tier, dpr);
  let msaa = t.msaa;
  let bloom = t.bloom;
  const bytes = () => targetBytes(cssW, cssH, pr, msaa, bloom);
  if (tier > 0) {
    const floor = Math.min(t.prCap, Math.max(dpr || 1, 1));
    for (let guard = 0; guard < 32 && bytes() > RT_BUDGET; guard++) {
      if (msaa > 2) msaa = 2;
      else if (pr > floor + 0.01) pr = Math.max(floor, pr * 0.9);
      else if (msaa > 0) msaa = 0;
      else if (bloom > 0.5) bloom = Math.max(0.5, bloom - 0.125);
      else break;
    }
  }
  return { pr, msaa, bloom, bytes: bytes() };
}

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
  if (/apple/.test(r)) {
    if (/apple m\d.*(pro|max|ultra)|apple gpu.*(pro|max|ultra)/.test(r)) return 4;
    return /apple m\d/.test(r) ? 3 : 2;
  }
  // High-end discrete: RTX x070 and up, RTX A-series, Titan, RX 6800+/7700+/9070 (the 4 needs >= 8 cores, see pickTier).
  if (/rtx [2-5]0[7-9]0|rtx a\d000|titan|rx (6[89]|7[7-9]|9[07])\d\d/.test(r)) return 4;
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
  if (t >= 4 && !(c.cores !== undefined && c.cores >= 8)) t = 3; // tier 4 wants a strong GPU *and* a strong host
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

/** Parses ?q= (0..4 | auto) and ?qmax= (0..4). A fixed ?q disables the governor. */
export function parseChoice(q: string | null, qmax: string | null, picked: Tier, stored: Tier | null): Choice {
  const max = qmax !== null && /^[0-4]$/.test(qmax) ? (Number(qmax) as Tier) : MAX_TIER;
  if (q !== null && /^[0-4]$/.test(q))
    return { tier: Math.min(Number(q), MAX_TIER) as Tier, auto: false, max: MAX_TIER };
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
    downs: Array<number>(TIERS.length).fill(0),
    retryAt: Array<number>(TIERS.length).fill(0),
    banned: Array.from({ length: TIERS.length }, (_, i) => banned?.[i] === true),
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
  return {
    frames: iv.length,
    fps: mean ? 1000 / mean : 0,
    p95: percentile(iv, 0.95),
    costP95: percentile(cs, 0.95),
    costs: cs.length,
  };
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
    if (
      s.frames >= GOV.minFrames &&
      s.costs >= GOV.minCostSamples &&
      s.costP95 < GOV.upCostP95 &&
      s.p95 <= 18.5 &&
      s.fps >= 57 &&
      slowFrac(g, now) < GOV.upSlowFrac
    )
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

// ------------------------------------------------------------------ glue decisions (what scene/governor.ts does with them)

/** What the scene does with the governor's verdict `t`: change tier, resync the governor, or nothing (fixed ?q = stats only). */
export type GovAction = 'apply' | 'sync' | 'none';

/** A climb is refused while the legacy ladder has degraded the tier-0 frame (level > 0): the governor is re-synced instead. */
export function govAction(t: Tier | null, tier: Tier, level: number, auto: boolean): GovAction {
  if (!auto || t === null) return 'none';
  return t > tier && level > 0 ? 'sync' : 'apply';
}

/** Dust density for a legacy ladder level (level 2+ halves it). */
export function dustFor(level: number): number {
  return level >= 2 ? 0.5 : 1;
}

/** Star density for a legacy ladder level (level 2+ thins it). */
export function starsFor(level: number): number {
  return level >= 2 ? 0.6 : 1;
}

/** Next legacy ladder level for the tier-0 last resort: 0 full, 1 no bloom, 2 half dust, 3 lower pixel ratio; -1 = nothing left. */
export function nextLevel(level: number, pr: number): number {
  if (level === 0) return 1;
  if (level === 1) return 2;
  return pr > 0.65 ? 3 : -1;
}

/** Pixel ratio after the last ladder step. */
export function ladderPixelRatio(pr: number): number {
  return Math.max(0.6, Math.min(pr, 1) * 0.75);
}

/**
 * Whether the legacy ladder samples this frame. It also counts start-up hitches (shader compile, first rebuild); under the
 * governor those are not a verdict, so it waits out a warm-up first (a fixed ?q=0 keeps the original behaviour byte for byte).
 */
export function ladderSamples(
  adaptive: boolean,
  tier: Tier,
  dtMs: number,
  auto: boolean,
  sinceStart: number,
  sinceTier: number,
): boolean {
  return adaptive && tier === 0 && dtMs < 1000 && (!auto || (sinceStart > 20000 && sinceTier > 8000));
}

/** True when the 95th percentile of the (ascending) frame intervals is slower than `slow` ms. */
export function ladderSlow(sorted: ArrayLike<number>, slow: number): boolean {
  return sorted[Math.floor(sorted.length * 0.95)] > slow;
}

/** Slowest interval (ms) the ladder tolerates: 28 ms, or 25 % over the frame cap's interval. */
export function slowThreshold(fps: number): number {
  return Math.max(28, fps > 0 ? (1000 / fps) * 1.25 : 0);
}
