// WebGL context-loss policy (pure: the clock and the reload record are injected, so node tests can drive it).
// The wall kiosk runs unattended: a lost GPU context must not leave a blank canvas forever.
// Lost -> pause rendering and wait; restored in time -> resume; not restored within RESTORE_MS -> reload the page,
// (the clock is Date.now(): the reload record outlives a page, performance.now() does not)
// but at most once per RELOAD_GUARD_MS so a machine whose GPU is really gone cannot reload-loop.

export const RESTORE_MS = 10_000;
export const RELOAD_GUARD_MS = 120_000;

export type LossAction = 'none' | 'pause' | 'resume' | 'reload';

export interface LossGuard {
  /** The `webglcontextlost` event. */
  lost(now: number): LossAction;
  /** The `webglcontextrestored` event. */
  restored(now: number): LossAction;
  /** Polled while lost (about once a second): 'reload' once the restore window has passed. */
  poll(now: number): LossAction;
  readonly isLost: boolean;
}

/** `lastReload` = when this tab last reloaded because of a loss (null = never); `onReload` records the new one. */
export function createLossGuard(lastReload: number | null, onReload: (now: number) => void): LossGuard {
  let lostAt: number | null = null;
  let reloaded = false;
  return {
    get isLost() {
      return lostAt !== null;
    },
    lost(now) {
      if (lostAt !== null) return 'none';
      lostAt = now;
      return 'pause';
    },
    restored() {
      if (lostAt === null) return 'none';
      lostAt = null;
      return 'resume';
    },
    poll(now) {
      if (lostAt === null || reloaded || now - lostAt < RESTORE_MS) return 'none';
      if (lastReload !== null && now - lastReload < RELOAD_GUARD_MS) return 'none';
      reloaded = true;
      onReload(now);
      return 'reload';
    },
  };
}

const KEY = 'labsky.ctxreload';

export function readLastReload(): number | null {
  try {
    const v = Number(sessionStorage.getItem(KEY));
    return v > 0 ? v : null;
  } catch {
    return null;
  }
}

export function writeLastReload(t: number): void {
  try {
    sessionStorage.setItem(KEY, String(t));
  } catch {
    /* private mode: the reload still happens, once per page life */
  }
}
