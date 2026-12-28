// Timelapse replay: `?replay=24h&speed=600` feeds the normal client store from /api/history instead of SSE; the
// scene and HUD only handle the rewind and the replay's clock. URL-driven and read-only; no controls.
// Pure helpers first (tested), driver last.
import type { Delta, Snapshot } from '@labsky/model';
import type { Store } from './state.ts';

export interface ReplayOptions {
  /** How far back to replay, ms. */
  windowMs: number;
  /** Replay seconds per real second. */
  speed: number;
  /** Seconds between frames the server should coalesce to (default: the recording interval). */
  step: number;
  /** false: stop at the end instead of looping (a video render waits for `__labskyReplay.done`). */
  loop: boolean;
}

export type HistoryFrame = Delta & { t: number };
export interface HistoryData {
  from: number;
  to: number;
  base: Snapshot;
  frames: HistoryFrame[];
}

const UNIT: Record<string, number> = { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 };
export const DEFAULT_WINDOW_MS = 24 * 3600_000;
export const DEFAULT_SPEED = 600;
export const MAX_SPEED = 100_000;

/** `?replay=24h` (also 90m, 2d, 3600s; bare `1`/empty = 24h). null when the parameter is absent or `0`/`off`. */
export function parseReplay(params: URLSearchParams): ReplayOptions | null {
  const r = params.get('replay');
  if (r === null || /^(0|off|false|no)$/i.test(r)) return null;
  const m = /^(\d+(?:\.\d+)?)([smhd])$/i.exec(r.trim());
  const windowMs = m ? Number(m[1]) * UNIT[m[2].toLowerCase()] : DEFAULT_WINDOW_MS;
  const speed = Number(params.get('speed'));
  const step = Number(params.get('step'));
  return {
    windowMs: windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS,
    speed: Number.isFinite(speed) && speed > 0 ? Math.min(MAX_SPEED, speed) : DEFAULT_SPEED,
    step: Number.isFinite(step) && step > 0 ? step : 0,
    loop: params.get('loop') !== '0',
  };
}

/** Replay-clock offset (ms from the start of the window) after `elapsedMs` of real time. Loops when asked. */
export function position(
  elapsedMs: number,
  speed: number,
  spanMs: number,
  loop = true,
): { offset: number; loops: number; done: boolean } {
  const raw = Math.max(0, elapsedMs) * speed;
  if (!(spanMs > 0)) return { offset: 0, loops: 0, done: true };
  if (!loop) return raw >= spanMs ? { offset: spanMs, loops: 0, done: true } : { offset: raw, loops: 0, done: false };
  return { offset: raw % spanMs, loops: Math.floor(raw / spanMs), done: false };
}

/** How many frames (oldest first, sorted by t) have taken effect at `at` (ms epoch). Binary search. */
export function framesUpTo(frames: readonly { t: number }[], at: number): number {
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].t <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** "REPLAY 14:02 (x600)" in the lab's time zone (falls back to the browser's when tz is unknown). */
export function chipText(at: number, speed: number, tz: string): string {
  let hm: string;
  try {
    hm = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: tz || undefined,
    }).format(at);
  } catch {
    hm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
  }
  return `REPLAY ${hm} (x${Number.isInteger(speed) ? speed : speed.toFixed(1)})`;
}

export function historyUrl(o: ReplayOptions): string {
  const q = new URLSearchParams({ from: `-${Math.round(o.windowMs / 1000)}s` });
  if (o.step) q.set('step', String(o.step));
  return `/api/history?${q}`;
}

export interface ReplayState {
  /** Replay clock, ms epoch. */
  t: number;
  from: number;
  to: number;
  speed: number;
  applied: number;
  frames: number;
  loops: number;
  done: boolean;
}

declare global {
  interface Window {
    /** Read by headless renders: wait for `done` (loop=0) or `loops >= 1`. */
    __labskyReplay?: ReplayState;
  }
}

export interface ReplayHooks {
  chip(text: string): void;
  /** Replay time (ms epoch), told before the lines up to it are applied. */
  clock(at: number): void;
  /** The replay (re)starts: drop the activity shown so far. Newer lines would push out the replayed ones. */
  clear(): void;
  /** History unavailable (off, empty, network): the caller falls back to the live stream. */
  fallback(): void;
}

const TICK_MS = 100;

/** Fetch history and drive `store` from it. Applies frames in order; a loop restarts from the base snapshot. */
export async function startReplay(
  store: Store,
  o: ReplayOptions,
  hooks: ReplayHooks,
  fetchFn: typeof fetch = fetch,
  now: () => number = () => performance.now(),
): Promise<void> {
  let data: HistoryData;
  try {
    const r = await fetchFn(historyUrl(o));
    if (!r.ok) throw new Error(`history ${r.status}`);
    data = (await r.json()) as HistoryData;
  } catch (err) {
    console.warn('labsky: replay unavailable, showing live', err);
    hooks.fallback();
    return;
  }
  const span = data.to - data.from;
  const t0 = now();
  let applied = 0;
  let loops = 0;
  const state: ReplayState = (window.__labskyReplay = {
    t: data.from,
    from: data.from,
    to: data.to,
    speed: o.speed,
    applied: 0,
    frames: data.frames.length,
    loops: 0,
    done: false,
  });
  const rewind = () => {
    hooks.clock(data.from);
    hooks.clear();
    store.replaying = true;
    store.forgetEvents();
    store.applySnapshot(data.base);
  };
  rewind();
  hooks.chip(chipText(data.from, o.speed, store.tz));
  const timer = setInterval(() => {
    const p = position(now() - t0, o.speed, span, o.loop);
    if (p.loops !== loops) {
      loops = p.loops;
      applied = 0;
      rewind(); // new loop: back to the state at the start of the window
    }
    hooks.clock(data.from + p.offset);
    const upto = framesUpTo(data.frames, data.from + p.offset);
    for (; applied < upto; applied++) store.applyDelta(data.frames[applied]);
    Object.assign(state, { t: data.from + p.offset, applied, loops, done: p.done });
    hooks.chip(chipText(state.t, o.speed, store.tz));
    if (p.done) clearInterval(timer);
  }, TICK_MS);
}
