import type { Adapter } from './adapters/types.ts';
import { sanitiseResult } from './sanitise.ts';
import type { Store } from './store.ts';

const TIMEOUT_CAP_MS = 15000;
// A dead source (wrong URL, service down) should be retried, not hammered. Five minutes keeps a recovered service
// visible again within a coffee break while cutting a 5 s adapter's timeout spam ~60x. Slow adapters whose own
// interval is already longer than this are never polled faster than their interval.
export const BACKOFF_CAP_MS = 5 * 60_000;
// The longest delay setTimeout can hold (~24.8 days). It turns a longer one into 1 ms: a busy loop, not a long wait.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Delay before the next poll. After `failures` consecutive failed polls the interval doubles per extra failure
 * (1st failure: one interval, 2nd: 2x, 3rd: 4x, ...) up to max(interval, BACKOFF_CAP_MS); the idle factor then
 * multiplies on top. No jitter: adapters already run on independent timers, and it keeps the schedule testable.
 */
export function nextDelay(intervalMs: number, failures: number, idleFactor: number): number {
  const exp = Math.min(Math.max(0, failures - 1), 30); // clamp: 2^30 is far past any cap, and avoids Infinity
  const backoff = Math.min(intervalMs * 2 ** exp, Math.max(intervalMs, BACKOFF_CAP_MS));
  return backoff * idleFactor;
}

/**
 * Runs every adapter on its own timer. A failing adapter only marks its source as down; its last good entities stay.
 * While no browser is connected, polls slow down by `idleFactor` so the lab is not woken for nobody.
 * Consecutive failures back off (see nextDelay); wakeOne(), and the first wake() of a failure streak, still poll at once.
 */
export class Poller {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private running = new Set<string>();
  private truncated = new Set<string>(); // sources already warned about: one line per capped stretch; only a clean (uncapped) poll ends it, a failed poll does not
  private failures = new Map<string, number>(); // consecutive failed polls per adapter; absent = last poll ok
  private last = new Map<string, number>(); // when the last poll per adapter started (it succeeded) or failed
  private retried = new Set<string>(); // failing sources that already got their immediate wake() retry; a good poll ends it
  private stopped = false;
  private adapters: Adapter[];
  private store: Store;
  private idleFactor: number;

  constructor(adapters: Adapter[], store: Store, idleFactor: number) {
    this.adapters = adapters;
    this.store = store;
    this.idleFactor = Math.max(1, idleFactor);
  }

  start(): void {
    for (const a of this.adapters) {
      this.store.setSource({ id: a.id, label: a.label, ok: false, error: 'starting' });
      a.start?.((e) => this.store.addEvent({ ...e, source: e.source || a.id }));
      void this.run(a);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    for (const a of this.adapters) a.stop?.();
  }

  /**
   * A browser connected after an idle stretch: drop the idle delay and poll everything that is due at the normal pace
   * (one interval after an answer, the backoff after a failure). A failing source is also retried at once, but only
   * once per failure streak, so reloading the only open page cannot hammer the sources.
   */
  wake(): void {
    if (this.stopped) return;
    for (const a of this.adapters) {
      if (this.running.has(a.id)) continue;
      clearTimeout(this.timers.get(a.id));
      const failures = this.failures.get(a.id) ?? 0;
      const retry = failures > 0 && !this.retried.has(a.id);
      const age = Date.now() - (this.last.get(a.id) ?? 0);
      const wait = nextDelay(a.intervalMs, failures, 1) - age;
      // A negative age means the clock was set back: poll rather than wait out the difference.
      if (!retry && age >= 0 && wait > 0) {
        this.schedule(a, wait);
        continue;
      }
      if (retry) this.retried.add(a.id);
      void this.run(a);
    }
  }

  /** Poll one adapter now (e.g. the agents list just changed). */
  wakeOne(id: string): Promise<void> {
    const a = this.adapters.find((x) => x.id === id);
    if (!a || this.running.has(id)) return Promise.resolve();
    clearTimeout(this.timers.get(id));
    return this.run(a);
  }

  private async run(a: Adapter): Promise<void> {
    if (this.stopped) return;
    this.running.add(a.id);
    const started = Date.now();
    const ms = Math.min(a.intervalMs, TIMEOUT_CAP_MS);
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The signal only helps adapters that honour it; the race cuts off one that never settles, so it cannot
      // stay in `running` forever (which would silence its source and block wake()).
      const cutoff = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`poll timed out after ${ms}ms`);
          ctl.abort(err);
          reject(err);
        }, ms);
      });
      let cut = '';
      const res = sanitiseResult(await Promise.race([Promise.resolve(a.poll(ctl.signal)), cutoff]), (w) => {
        cut = cut ? `${cut}; ${w}` : w;
      });
      if (!cut) this.truncated.delete(a.id);
      else if (!this.truncated.has(a.id)) {
        this.truncated.add(a.id);
        console.warn(`[${a.id}] result truncated: ${cut}`);
      }
      this.store.applyResult(a.id, res.entities, res.edges);
      this.store.setSource({ id: a.id, label: a.label, ok: true, lastOk: Date.now() });
      this.failures.delete(a.id);
      this.retried.delete(a.id);
      this.last.set(a.id, started);
    } catch (err) {
      this.last.set(a.id, Date.now());
      this.failures.set(a.id, (this.failures.get(a.id) ?? 0) + 1);
      const prev = this.store.getSource(a.id);
      const msg = err instanceof Error ? err.message : String(err);
      this.store.setSource({ id: a.id, label: a.label, ok: false, error: msg.slice(0, 160), lastOk: prev?.lastOk });
      if (prev?.ok) console.warn(`[${a.id}] poll failed: ${msg}`);
    } finally {
      clearTimeout(timer);
      this.running.delete(a.id);
    }
    if (this.stopped) return;
    const delay = nextDelay(
      a.intervalMs,
      this.failures.get(a.id) ?? 0,
      this.store.watchers === 0 ? this.idleFactor : 1,
    );
    this.schedule(a, delay);
  }

  private schedule(a: Adapter, delay: number): void {
    this.timers.set(
      a.id,
      setTimeout(() => void this.run(a), Math.min(delay, MAX_TIMEOUT_MS)),
    );
  }
}
