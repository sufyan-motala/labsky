import type { Adapter } from './adapters/types.ts';
import { sanitiseResult } from './sanitise.ts';
import type { Store } from './store.ts';

const TIMEOUT_CAP_MS = 15000;
// A dead source (wrong URL, service down) should be retried, not hammered. Five minutes keeps a recovered service
// visible again within a coffee break while cutting a 5 s adapter's timeout spam ~60x. Slow adapters whose own
// interval is already longer than this are never polled faster than their interval.
export const BACKOFF_CAP_MS = 5 * 60_000;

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
 * Consecutive failures back off (see nextDelay); wake()/wakeOne() still poll at once, since a viewer just arrived.
 */
export class Poller {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private running = new Set<string>();
  private truncated = new Set<string>(); // sources already warned about: one line per capped stretch; only a clean (uncapped) poll ends it, a failed poll does not
  private failures = new Map<string, number>(); // consecutive failed polls per adapter; absent = last poll ok
  private fresh = new Map<string, number>(); // start of the last poll per adapter, only while that poll succeeded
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
   * A browser connected after an idle stretch: poll everything now, except a source that answered less than one
   * interval ago. That one goes back to its normal pace, so reloading the only open page cannot hammer the sources.
   */
  wake(): void {
    if (this.stopped) return;
    for (const a of this.adapters) {
      if (this.running.has(a.id)) continue;
      clearTimeout(this.timers.get(a.id));
      const age = Date.now() - (this.fresh.get(a.id) ?? 0);
      // A negative age means the clock was set back: poll rather than wait out the difference.
      if (age >= 0 && age < a.intervalMs) this.schedule(a, a.intervalMs - age);
      else void this.run(a);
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
      this.fresh.set(a.id, started);
    } catch (err) {
      this.fresh.delete(a.id);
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
      setTimeout(() => void this.run(a), delay),
    );
  }
}
