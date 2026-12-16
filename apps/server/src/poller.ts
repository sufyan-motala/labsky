import type { Adapter } from './adapters/types.ts';
import { sanitiseResult } from './sanitise.ts';
import type { Store } from './store.ts';

const TIMEOUT_CAP_MS = 15000;

/**
 * Runs every adapter on its own timer. A failing adapter only marks its source as down; its last good entities stay.
 * While no browser is connected, polls slow down by `idleFactor` so the lab is not woken for nobody.
 */
export class Poller {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private running = new Set<string>();
  private truncated = new Set<string>(); // sources already warned about: one line per capped stretch; only a clean (uncapped) poll ends it, a failed poll does not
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

  /** Poll everything now (a browser connected after an idle stretch). */
  wake(): void {
    for (const a of this.adapters) {
      if (this.running.has(a.id)) continue;
      clearTimeout(this.timers.get(a.id));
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
    } catch (err) {
      const prev = this.store.getSource(a.id);
      const msg = err instanceof Error ? err.message : String(err);
      this.store.setSource({ id: a.id, label: a.label, ok: false, error: msg.slice(0, 160), lastOk: prev?.lastOk });
      if (prev?.ok) console.warn(`[${a.id}] poll failed: ${msg}`);
    } finally {
      clearTimeout(timer);
      this.running.delete(a.id);
    }
    if (this.stopped) return;
    const delay = a.intervalMs * (this.store.watchers === 0 ? this.idleFactor : 1);
    this.timers.set(
      a.id,
      setTimeout(() => void this.run(a), delay),
    );
  }
}
