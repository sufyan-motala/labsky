// Tool-call pulses and subagent moons: pure timing/colour logic (three-free, unit-tested).
// A pulse is a bright bead that rides an agent beam (it reuses the beam's own glow slots: no extra sprites, no new
// buffers) coloured by the tool class; a subagent body splits off its parent agent and rejoins when it reports back.
import { TOOL_HEX } from '../palette-hex.ts';
import type { Body, UniverseState } from './types.ts';

/** Class names in code order: code 0 = untagged (no pulse), 1..6 = these. */
export const TOOL_NAMES = ['read', 'write', 'shell', 'net', 'agent', 'other'] as const;

/** Gain per class (`other` is dimmer so it never outshouts a real class). */
const TOOL_GAIN = [1, 1, 1, 1.15, 1.1, 0.7];

/** RGB per code (index 0 is black), already scaled by the class gain. Built once at import. */
export const TOOL_RGB: Float32Array = (() => {
  const a = new Float32Array((TOOL_NAMES.length + 1) * 3);
  TOOL_NAMES.forEach((n, i) => {
    const h = parseInt(TOOL_HEX[n].slice(1), 16);
    a[(i + 1) * 3] = (((h >> 16) & 255) / 255) * TOOL_GAIN[i];
    a[(i + 1) * 3 + 1] = (((h >> 8) & 255) / 255) * TOOL_GAIN[i];
    a[(i + 1) * 3 + 2] = ((h & 255) / 255) * TOOL_GAIN[i];
  });
  return a;
})();

/** 0 for an untagged (or unknown) tool, else 1..6. */
export function toolCode(tool: string | undefined): number {
  if (!tool) return 0;
  const i = (TOOL_NAMES as readonly string[]).indexOf(tool);
  return i + 1;
}

/** The pulse trails the comet head by this fraction of the travel time, so it is always behind the drawn thread. */
export const PULSE_DELAY = 0.2;
/** Seconds the pulse lingers (flaring) at the target after arriving. */
export const PULSE_FADE = 0.45;

const ease = (x: number): number => (x < 0.5 ? 2 * x * x : 1 - 2 * (1 - x) * (1 - x));

/** Where along the beam (0..1) the pulse is at `age`, or -1 when it has not started / is over. Same easing as the head. */
export function pulsePos(age: number, travel: number): number {
  const t0 = PULSE_DELAY * travel;
  if (age < t0 || age > travel + PULSE_FADE) return -1;
  const x = (age - t0) / (travel - t0);
  return x >= 1 ? 1 : ease(Math.max(x, 0));
}

/** Brightness 0..1: quick fade-in, full in flight, a short fade after arrival. */
export function pulseGain(age: number, travel: number): number {
  const t0 = PULSE_DELAY * travel;
  const a = Math.min(1, (age - t0) * 8);
  const b = age > travel ? Math.max(0, 1 - (age - travel) / PULSE_FADE) : 1;
  return a < 0 ? 0 : a * b;
}

// ---- Subagent moon: it separates from its parent agent body, then rejoins when it reports back.
export const SPLIT_S = 1.6; // seconds to travel out / back

/** Moves `split` (0 = on the parent, 1 = at its own orbit) toward `target` (0 or 1) at 1/SPLIT_S per second. */
export function splitStep(split: number, target: number, dt: number): number {
  const d = dt / SPLIT_S;
  return split < target ? Math.min(target, split + d) : Math.max(target, split - d);
}

/** Position fraction along parent -> own orbit: ease-out with a small overshoot, so the moon visibly "pops" off. */
export function splitCurve(s: number): number {
  if (s <= 0) return 0;
  if (s >= 1) return 1;
  const c = 1.2;
  const x = s - 1;
  return 1 + (c + 1) * x * x * x + c * x * x;
}

// ---- Per-body moon state (per-frame path: no allocation after a body's first frame).
/** Survives universe rebuilds (every topology change builds a new Universe), so a live subagent does not re-split. */
const memo = new Map<string, Float64Array>();

/** Index of the agent body this one splits from, or -1 (not a subagent). */
function parentAgent(uni: UniverseState, b: Body): number {
  const pe = b.e.parent;
  if (b.kind !== 'agent' || !pe) return -1;
  const pi = uni.byId.get(pe);
  return pi !== undefined && uni.bodies[pi].kind === 'agent' && uni.bodies[pi] !== b ? pi : -1;
}

/**
 * A replay (re)starts in the past, with the store already there: the subagents it has now are out at their orbit, any
 * other is yet to split off. The bodies of those stay until the next rebuild, with a state that `memo` does not know.
 */
export function dropMoons(uni: UniverseState): void {
  const { entities } = uni.store;
  memo.clear();
  for (const e of entities.values()) {
    if (e.kind === 'agent' && e.parent && entities.get(e.parent)?.kind === 'agent')
      memo.set(e.id, Float64Array.of(1, 1));
  }
  for (const b of uni.bodies) {
    if (parentAgent(uni, b) >= 0) b.moon = memo.get(b.id) ?? b.moon ?? Float64Array.of(0, 1);
  }
}

/** After the body's own orbit position is set: pulls a splitting subagent toward its parent agent. */
export function stepMoon(uni: UniverseState, b: Body, dt: number): void {
  const pi = parentAgent(uni, b);
  if (pi < 0) return;
  let m = b.moon;
  if (!m) {
    m = memo.get(b.id);
    if (!m) {
      m = new Float64Array(2);
      m[1] = 1;
      memo.set(b.id, m);
    }
    b.moon = m;
  }
  m[0] = splitStep(m[0], m[1], dt);
  if (m[0] >= 1) return;
  const f = splitCurve(m[0]);
  const a = uni.bodies[pi].pos;
  b.pos.set(a.x + (b.pos.x - a.x) * f, a.y + (b.pos.y - a.y) * f, a.z + (b.pos.z - a.z) * f);
}

/** An event from the parent to a settled subagent is its report back: it rejoins the parent (and then fades with its entity). */
export function moonEvent(uni: UniverseState, from: number, to: number): void {
  const m = uni.bodies[to].moon;
  if (m && m[0] >= 0.99 && parentAgent(uni, uni.bodies[to]) === from) m[1] = 0;
}
