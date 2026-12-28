// Run constellations, pure logic (no three.js): an agent's consecutive tool calls form a "run"; each call is a node,
// its class decides where the node goes, and when the run ends the shape freezes, orbits its agent and fades.
//   run   = consecutive tool events by one actor; it ends when that agent's published state leaves working (after it
//           was seen working during the run) or when the actor goes quiet for IDLE_END_S.
//   shape = a deterministic walk: repeating a class takes small curling steps (a tight cluster), changing class takes
//           a long step in that class's own direction (a branch). Long, varied runs therefore spread wide; short or
//           monotone ones stay a small knot. The whole shape is squashed into the unit ball.
// Everything is preallocated (MAX_CONST slots x MAX_NODES nodes), so the per-frame path never allocates.
import { toolIndex } from './tool-colors.ts';

export const MAX_NODES = 48;
export const MAX_CONST = 6;
/** Silence after which a run ends even if the agent never reported a state. */
export const IDLE_END_S = 25;
/** A run shorter than this is not a shape: it is dropped instead of frozen. */
export const MIN_NODES = 2;
export const DEFAULT_FADE_MIN = 3;
export const MAX_FADE_MIN = 120;
/** Step lengths of the walk, and the walk radius that maps to ~76% of the unit ball (tanh squash). */
const STEP_SAME = 0.34;
const STEP_BRANCH = 1.0;
const WALK_SCALE = 5;
const GOLDEN_ANGLE = 2.399963;

export interface Slot {
  used: boolean;
  live: boolean;
  actor: string;
  seed: number;
  n: number;
  /** Class index (tool-colors TOOLS) of each node. */
  cls: Uint8Array;
  /** Node positions in the unit ball (local frame). */
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  /** Tracker time each node was added (its pop-in flash). */
  at: Float32Array;
  /** The unsquashed walk position, a streak counter and the time of the last node. */
  wx: number;
  wy: number;
  wz: number;
  streak: number;
  last: number;
  frozenAt: number;
  /** Seen `working` during this run (so a state that was idle when the first call arrived does not end it at once). */
  sawWorking: boolean;
  /** Renderer bookkeeping: glow / line slots were written last frame, so they must be cleared once when this goes away. */
  drawn: boolean;
  /** Last rotation angle and world position of the newest node (read by ?debug). */
  ang: number;
  px: number;
  py: number;
  pz: number;
}

export interface Tracker {
  /** Seconds of fade after a freeze; 0 = effect off (nothing is recorded). */
  fadeS: number;
  now: number;
  slots: Slot[];
}

export function makeSlot(): Slot {
  return {
    used: false,
    live: false,
    actor: '',
    seed: 0,
    n: 0,
    cls: new Uint8Array(MAX_NODES),
    x: new Float32Array(MAX_NODES),
    y: new Float32Array(MAX_NODES),
    z: new Float32Array(MAX_NODES),
    at: new Float32Array(MAX_NODES),
    wx: 0,
    wy: 0,
    wz: 0,
    streak: 0,
    last: 0,
    frozenAt: 0,
    sawWorking: false,
    drawn: false,
    ang: 0,
    px: 0,
    py: 0,
    pz: 0,
  };
}

export function makeTracker(fadeS: number): Tracker {
  const slots: Slot[] = [];
  for (let i = 0; i < MAX_CONST; i++) slots.push(makeSlot());
  return { fadeS, now: 0, slots };
}

/** `?constellation=<minutes>` -> fade seconds; 0 = off, unparsable / out of range = the default. */
export function fadeFromSearch(search: string): number {
  const m = /[?&]constellation=([^&]*)/.exec(search);
  if (!m) return DEFAULT_FADE_MIN * 60;
  const v = Number(m[1]);
  return m[1] !== '' && Number.isFinite(v) && v >= 0 && v <= MAX_FADE_MIN ? v * 60 : DEFAULT_FADE_MIN * 60;
}

/** FNV-1a: a stable 32-bit seed per actor id. */
export function seedOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h >>> 0;
}

/** Deterministic [0,1) from a seed and an index (a small integer hash; no Math.random anywhere). */
export function hash01(seed: number, i: number): number {
  let h = (seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** The direction a class branches in: six points spread over the sphere (a Fibonacci lattice), turned per actor. */
function classDir(k: number, seed: number, out: number[]): void {
  const y = 1 - (2 * (k + 0.5)) / 6;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const a = k * GOLDEN_ANGLE + hash01(seed, 1000) * 6.2831853;
  out[0] = Math.cos(a) * r;
  out[1] = y;
  out[2] = Math.sin(a) * r;
}

const dir: number[] = [0, 0, 0];

/** Where node `s.n` goes, given its class: appends to the slot's arrays and advances the walk. Allocation-free. */
function place(s: Slot, k: number): void {
  const i = s.n;
  classDir(k, s.seed, dir);
  const same = i > 0 && s.cls[i - 1] === k;
  let sx: number;
  let sy: number;
  let sz: number;
  if (same) {
    // Same class again: a small step that curls around the class axis, so repeats pile up into a tight spiral.
    s.streak++;
    const hx = Math.abs(dir[1]) > 0.9 ? 1 : 0;
    const hy = hx ? 0 : 1;
    // u = normalize(dir x helper), v = dir x u
    let ux = dir[1] * 0 - dir[2] * hy;
    let uy = dir[2] * hx - dir[0] * 0;
    let uz = dir[0] * hy - dir[1] * hx;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul;
    uy /= ul;
    uz /= ul;
    const vx = dir[1] * uz - dir[2] * uy;
    const vy = dir[2] * ux - dir[0] * uz;
    const vz = dir[0] * uy - dir[1] * ux;
    const a = s.streak * GOLDEN_ANGLE + hash01(s.seed, i) * 0.6;
    const c = Math.cos(a) * STEP_SAME;
    const sn = Math.sin(a) * STEP_SAME;
    sx = dir[0] * STEP_SAME * 0.12 + ux * c + vx * sn;
    sy = dir[1] * STEP_SAME * 0.12 + uy * c + vy * sn;
    sz = dir[2] * STEP_SAME * 0.12 + uz * c + vz * sn;
  } else {
    // Class change (or the first node): a long step out along the new class's own direction, with a little jitter.
    s.streak = 0;
    const j = i === 0 ? 0 : 0.25;
    sx = dir[0] * STEP_BRANCH + (hash01(s.seed, i * 3) - 0.5) * j;
    sy = dir[1] * STEP_BRANCH + (hash01(s.seed, i * 3 + 1) - 0.5) * j;
    sz = dir[2] * STEP_BRANCH + (hash01(s.seed, i * 3 + 2) - 0.5) * j;
  }
  s.wx += sx;
  s.wy += sy;
  s.wz += sz;
  // The first node sits at the origin of the walk; squash keeps even a 48-node run inside the unit ball.
  const len = Math.hypot(s.wx, s.wy, s.wz);
  const f = len > 1e-6 ? Math.tanh(len / WALK_SCALE) / len : 0;
  s.x[i] = s.wx * f;
  s.y[i] = s.wy * f;
  s.z[i] = s.wz * f;
  s.cls[i] = k;
}

function reset(s: Slot, actor: string, now: number): void {
  s.used = true;
  s.live = true;
  s.actor = actor;
  s.seed = seedOf(actor);
  s.n = 0;
  s.wx = s.wy = s.wz = 0;
  s.streak = 0;
  s.last = now;
  s.frozenAt = 0;
  s.sawWorking = false;
}

/** Seconds left before a frozen shape is gone (live shapes: infinity), the eviction order. */
function remaining(tr: Tracker, s: Slot): number {
  return s.live ? Infinity : tr.fadeS - (tr.now - s.frozenAt);
}

/** A free slot; failing that the frozen shape closest to fading out; failing that the live run quiet the longest. */
export function pickSlot(tr: Tracker): Slot {
  let best: Slot | undefined;
  for (const s of tr.slots) {
    if (!s.used) return s;
    if (!best || remaining(tr, s) < remaining(tr, best) || (best.live && s.live && s.last < best.last)) best = s;
  }
  return best as Slot;
}

/** The live run of `actor`, if any. */
export function liveOf(tr: Tracker, actor: string): Slot | undefined {
  for (const s of tr.slots) if (s.used && s.live && s.actor === actor) return s;
  return undefined;
}

/**
 * One tool-tagged event by `actor`: extends its live run (or starts one). Returns false when nothing was recorded
 * (effect off, unknown class). A run already at MAX_NODES keeps going silently: later calls extend nothing, but
 * keep the run alive so the shape freezes when the work really ends.
 */
export function noteTool(tr: Tracker, actor: string, tool: string | undefined): boolean {
  const k = toolIndex(tool);
  if (tr.fadeS <= 0 || k < 0) return false;
  let s = liveOf(tr, actor);
  if (!s) {
    s = pickSlot(tr);
    reset(s, actor, tr.now);
  }
  s.last = tr.now;
  if (s.n < MAX_NODES) {
    place(s, k);
    s.at[s.n] = tr.now;
    s.n++;
  }
  return true;
}

/** End a run: it freezes into a fading shape, or vanishes when it was too short to be one. */
export function endRun(tr: Tracker, s: Slot): void {
  if (!s.live) return;
  if (s.n < MIN_NODES) {
    s.used = false;
    s.live = false;
    return;
  }
  s.live = false;
  s.frozenAt = tr.now;
}

/** A replay (re)starts in the past: no run so far, going or frozen, has happened yet. The renderer hides their dots. */
export function dropRuns(tr: Tracker): void {
  for (const s of tr.slots) s.used = s.live = false;
}

/** The actor's published state this frame (metrics.state: 1 working; anything else leaves it; -1 = no such agent). */
export function observeState(tr: Tracker, s: Slot, state: number): void {
  if (!s.used || !s.live) return;
  if (state === 1) s.sawWorking = true;
  else if (s.sawWorking || state < 0) endRun(tr, s);
}

/** Advances time: silent runs end, expired shapes are released. */
export function tick(tr: Tracker, dt: number): void {
  tr.now += dt;
  for (const s of tr.slots) {
    if (!s.used) continue;
    if (s.live) {
      if (tr.now - s.last > IDLE_END_S) endRun(tr, s);
    } else if (tr.now - s.frozenAt >= tr.fadeS) s.used = false;
  }
}

/** Brightness 0..1: a live run is full; a frozen one holds, then eases out to 0 over the fade (eased cubic). */
export function fadeOf(tr: Tracker, s: Slot): number {
  if (!s.used) return 0;
  if (s.live) return 1;
  const u = (tr.now - s.frozenAt) / tr.fadeS;
  if (u >= 1) return 0;
  if (u <= 0) return 1;
  const v = 1 - u;
  return v * v * (0.4 + 0.6 * v);
}

/** Pop-in flash of a node added `age` seconds ago: 1 at birth, 0 after ~1.2 s. */
export function pop(age: number): number {
  return age >= 1.2 ? 0 : (1 - age / 1.2) * (1 - age / 1.2);
}

export function liveCount(tr: Tracker): number {
  let n = 0;
  for (const s of tr.slots) if (s.used) n++;
  return n;
}

/** One tracker per Store, so shapes survive a universe rebuild (topology change creates a new Universe). */
const trackers = new WeakMap<object, Tracker>();
export function trackerFor(key: object, fadeS: number): Tracker {
  let t = trackers.get(key);
  if (!t) trackers.set(key, (t = makeTracker(fadeS)));
  else t.fadeS = fadeS;
  return t;
}
