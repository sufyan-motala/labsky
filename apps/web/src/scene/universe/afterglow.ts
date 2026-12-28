// Afterglow: a body an agent event touched keeps a faint warm ember that decays over hours, so the wall shows where
// agent work happened recently. Pure helpers (maths + (de)serialisation) plus two tiny per-body steps. At ember 0
// every consumer adds exactly 0 / multiplies by exactly 1, so the calm sky is the one it always was.
import { Color } from 'three';
import type { UniverseState } from './types.ts';

/** Default half-life of an ember, seconds (~2 h): the wall still hints at work done a few hours ago. */
export const EMBER_HALF_LIFE_S = 7200;
/** How much one touch adds (1 - h is filled by this fraction, so repeated work saturates toward 1, never past). */
export const EMBER_GAIN = 0.3;
/** The host (galaxy) of a touched body warms too, less, so you can see WHICH galaxy the work happened in. */
export const EMBER_HOST_GAIN = 0.12;
/** Below this an ember is off (and not persisted). */
export const EMBER_MIN = 0.01;
/** Persisted entries cap: a huge lab must not grow localStorage without bound. */
export const EMBER_MAX_SAVED = 300;
export const EMBER_KEY = 'labsky.afterglow';
/** Look: warm amber added to the halo colour, plus a size/brightness lift, all scaled by the ember level. */
export const EMBER_C = new Color('#ff8a3a');
export const EMBER_SIZE = 0.5;
export const EMBER_INTEN = 1.2;
/** Seconds between persistence writes after a touch. */
const SAVE_EVERY_S = 3;

/** Multiplier for `dt` seconds of decay at half-life `hl` (hl <= 0: effect off, everything is gone at once). */
export function decayFactor(dt: number, hl: number): number {
  return hl > 0 ? Math.pow(2, -dt / hl) : 0;
}

/** Heat after one touch of strength `gain`: saturating accumulation in 0..1. */
export function addHeat(h: number, gain: number): number {
  return h + (1 - h) * gain;
}

/** `?afterglow=<hours>` overrides the half-life; 0 turns the effect off. Anything unparsable keeps the default. */
export function halfLifeFromSearch(search: string): number {
  const m = /[?&]afterglow=([^&]*)/.exec(search);
  if (!m) return EMBER_HALF_LIFE_S;
  const h = Number(m[1]);
  return Number.isFinite(h) && h >= 0 && h <= 720 ? h * 3600 : EMBER_HALF_LIFE_S;
}

/** One JSON blob: the wall-clock time of the save and each hot body's level at that moment. */
export function serializeEmbers(levels: Record<string, number>, nowMs: number): string {
  const ids = Object.keys(levels)
    .filter((k) => levels[k] >= EMBER_MIN)
    .sort((a, b) => levels[b] - levels[a])
    .slice(0, EMBER_MAX_SAVED);
  const h: Record<string, number> = {};
  for (const id of ids) h[id] = +levels[id].toFixed(3);
  return JSON.stringify({ at: nowMs, h });
}

/** Levels as they are NOW: the saved ones decayed by the wall-clock time since the save. Garbage in = nothing out. */
export function parseEmbers(raw: string | null, nowMs: number, hl: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw) return out;
  try {
    const v = JSON.parse(raw) as { at?: unknown; h?: unknown };
    if (typeof v.at !== 'number' || !v.h || typeof v.h !== 'object') return out;
    const f = decayFactor(Math.max(0, (nowMs - v.at) / 1000), hl);
    for (const [id, lv] of Object.entries(v.h as Record<string, unknown>)) {
      if (typeof lv !== 'number' || !(lv > 0)) continue;
      const x = Math.min(1, lv) * f;
      if (x >= EMBER_MIN) out[id] = x;
    }
  } catch {
    // corrupt blob: start cold
  }
  return out;
}

function storage(): Storage | undefined {
  try {
    return typeof location === 'undefined' || typeof localStorage === 'undefined' ? undefined : localStorage; // node tests: no location, no storage
  } catch {
    return undefined; // storage blocked (privacy mode)
  }
}

/** At build: restore embers persisted by an earlier page load (localStorage outlives kiosk restarts). */
export function loadEmbers(uni: UniverseState, nowMs: number): void {
  const st = storage();
  if (!st || uni.emberHl <= 0 || uni.store.replaying) return; // saved from live: in a replay it has not happened yet
  let raw: string | null = null;
  try {
    raw = st.getItem(EMBER_KEY);
  } catch {
    return;
  }
  const lv = parseEmbers(raw, nowMs, uni.emberHl);
  for (const id of Object.keys(lv)) {
    const i = uni.byId.get(id);
    if (i !== undefined && i !== 0) uni.bodies[i].ember = lv[id];
  }
}

/** A replay (re)starts in the past: none of the glow so far, live or from the last pass, has happened yet. */
export function dropEmbers(uni: UniverseState): void {
  uni.store.replayEmbers.clear();
  for (const b of uni.bodies) b.ember = 0;
}

/**
 * At rebuild: a replay's embers are never saved, so `loadEmbers` cannot restore them. The store remembers them instead,
 * also for a body that is gone now: a recreated container is back a few frames later.
 */
export function carryEmbers(uni: UniverseState, old: UniverseState, nowMs: number): void {
  if (!uni.store.replaying) return; // live: the saved copy, decayed by wall-clock time, is the truth
  const kept = uni.store.replayEmbers;
  for (const b of old.bodies) kept.set(b.id, { level: b.ember, at: nowMs });
  for (const b of uni.bodies) {
    const k = kept.get(b.id);
    if (k) b.ember = k.level * decayFactor((nowMs - k.at) / 1000, uni.emberHl);
  }
}

function saveEmbers(uni: UniverseState): void {
  const st = storage();
  if (!st || uni.store.replaying) return; // replayed work is old: saved now, the live wall would glow with it
  const lv: Record<string, number> = {};
  for (const b of uni.bodies) if (b.ember >= EMBER_MIN) lv[b.id] = b.ember;
  try {
    st.setItem(EMBER_KEY, serializeEmbers(lv, Date.now()));
  } catch {
    // quota / blocked: the effect still works in memory
  }
}

/** An agent event touched `i`: it warms, and its host warms a little. The core is skipped (it touches everything). */
export function touchBody(uni: UniverseState, i: number, host: number): void {
  if (uni.emberHl <= 0 || i <= 0) return;
  const b = uni.bodies[i];
  if (b.kind === 'agent') return; // agents already glow on their own; embers mark the places they worked
  b.ember = addHeat(b.ember, EMBER_GAIN);
  if (host > 0 && host !== i) uni.bodies[host].ember = addHeat(uni.bodies[host].ember, EMBER_HOST_GAIN);
  uni.emberDirty = true;
}

/** Per frame: decay every ember (no allocation) and write the persisted copy at most every few seconds. */
export function stepEmbers(uni: UniverseState, dt: number): void {
  const f = decayFactor(dt, uni.emberHl);
  const B = uni.bodies;
  for (let i = 0; i < B.length; i++) {
    const b = B[i];
    if (b.ember <= 0) continue;
    b.ember *= f;
    if (b.ember < EMBER_MIN * 0.5) b.ember = 0;
  }
  uni.emberIdle += dt;
  if (uni.emberDirty && uni.emberIdle >= SAVE_EVERY_S) {
    uni.emberDirty = false;
    uni.emberIdle = 0;
    saveEmbers(uni);
  }
}
