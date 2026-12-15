// Live signals from Prometheus numbers, as terminal lines: GPU busy/idle, WAN throughput high/quiet, UniFi clients
// leaving, host memory and temperature. All are state transitions with hysteresis plus a per-signal cooldown, so a
// value hovering at a threshold cannot spam the log. Pure: state in, lines out (tested without a network).
import type { Entity } from '@labsky/model';
import type { NewEvent } from '../store.ts';
import { fmtBitRate } from './util.ts';

export const GPU_BUSY = 0.3; // fraction; goes idle again below GPU_IDLE
export const GPU_IDLE = 0.15;
export const MEM_HIGH = 0.85;
export const MEM_OK = 0.8;
export const TEMP_HIGH_C = 80;
export const TEMP_OK_C = 75;
export const WAN_FLOOR = 1024 * 1024; // bytes/s: below this nothing is "busy", whatever the recent peak was
export const WAN_HIGH_OF_PEAK = 0.5; // busy at >= 50% of the recent peak (and above the floor)...
export const WAN_QUIET_OF_PEAK = 0.25; // ...quiet again below 25%
const WAN_PEAK_HALF_LIFE_MS = 6 * 3600 * 1000;
const COOLDOWN_MS = 2 * 60 * 1000;
const LEAVE_COOLDOWN_MS = 3 * 60 * 1000;

export interface SignalState {
  latched: Map<string, boolean>; // signal key -> currently in the "on" state
  lastEmit: Map<string, number>;
  wanPeak: { rx: number; tx: number };
  lastNow: number;
  clients?: number; // count at the last leave line (or the highest seen since)
  primed: boolean;
}

export const newSignalState = (): SignalState => ({
  latched: new Map(),
  lastEmit: new Map(),
  wanPeak: { rx: 0, tx: 0 },
  lastNow: 0,
  primed: false,
});

export function signals(st: SignalState, entities: Entity[], now = Date.now()): NewEvent[] {
  const out: NewEvent[] = [];
  const say = (
    key: string,
    level: NewEvent['level'],
    text: string,
    target: string,
    cooldown = COOLDOWN_MS,
  ): boolean => {
    if (now - (st.lastEmit.get(key) ?? -Infinity) < cooldown) return false;
    st.lastEmit.set(key, now);
    out.push({ source: 'prometheus', level, text, target });
    return true;
  };
  /** Schmitt trigger: returns [changed, nowOn]. A change blocked by the cooldown is retried next poll (state not moved). */
  const latch = (key: string, v: number | undefined, hi: number, lo: number): [boolean, boolean] => {
    const was = st.latched.get(key) ?? false;
    if (v === undefined) return [false, was];
    const on = was ? v >= lo : v >= hi;
    return [on !== was, on];
  };
  const commit = (key: string, on: boolean) => st.latched.set(key, on);

  for (const e of entities) {
    const m = e.metrics ?? {};
    if (e.kind === 'host') {
      if (m.gpu !== undefined) {
        const key = `gpu:${e.id}`;
        const [changed, on] = latch(key, m.gpu, GPU_BUSY, GPU_IDLE);
        const pct = Math.round(m.gpu * 100);
        if (!st.primed)
          commit(key, on); // already busy at startup: just the baseline
        else if (changed && say(key, 'info', on ? `${e.label} GPU busy (${pct}%)` : `${e.label} GPU idle again`, e.id))
          commit(key, on);
      }
      if (e.weak) continue;
      const checks: [string, number | undefined, number, number, (v: number) => string, (v: number) => string][] = [
        [
          'mem',
          m.mem,
          MEM_HIGH,
          MEM_OK,
          (v) => `${e.label} memory high (${Math.round(v * 100)}%)`,
          (v) => `${e.label} memory back to normal (${Math.round(v * 100)}%)`,
        ],
        [
          'temp',
          m.temp,
          TEMP_HIGH_C,
          TEMP_OK_C,
          (v) => `${e.label} running hot (${Math.round(v)}°C)`,
          (v) => `${e.label} cooled down (${Math.round(v)}°C)`,
        ],
      ];
      for (const [name, v, hi, lo, up, down] of checks) {
        const key = `${name}:${e.id}`;
        const [changed, on] = latch(key, v, hi, lo);
        if (v === undefined) continue;
        // a bad state already present at startup is worth one line; a good one is not
        if (!st.primed) {
          commit(key, on);
          if (on) say(key, 'warn', up(v), e.id);
        } else if (changed && say(key, on ? 'warn' : 'info', on ? up(v) : down(v), e.id)) commit(key, on);
      }
    } else if (e.kind === 'core') {
      const dt = st.lastNow ? now - st.lastNow : 0;
      for (const dir of ['rx', 'tx'] as const) {
        const v = m[dir];
        if (v === undefined) continue;
        st.wanPeak[dir] = Math.max(v, st.wanPeak[dir] * 0.5 ** (dt / WAN_PEAK_HALF_LIFE_MS));
        const peak = st.wanPeak[dir];
        const key = `wan:${dir}`;
        const was = st.latched.get(key) ?? false;
        const on = was
          ? v >= Math.max(WAN_FLOOR / 2, peak * WAN_QUIET_OF_PEAK)
          : v >= Math.max(WAN_FLOOR, peak * WAN_HIGH_OF_PEAK);
        const what = `WAN ${dir === 'rx' ? 'download' : 'upload'}`;
        if (!st.primed) commit(key, on);
        else if (on !== was && say(key, 'info', on ? `${what} busy (${fmtBitRate(v)})` : `${what} quiet again`, e.id))
          commit(key, on);
      }
      // Joins already have their own per-client lines (prometheus-map transitions); leaves are only visible as a count.
      const n = m.clients;
      if (n !== undefined) {
        if (st.clients === undefined || n > st.clients) st.clients = n;
        else if (
          n < st.clients &&
          st.primed &&
          say(
            'clients:leave',
            'info',
            `${st.clients - n === 1 ? 'a client' : `${st.clients - n} clients`} left (${n} online)`,
            e.id,
            LEAVE_COOLDOWN_MS,
          )
        )
          st.clients = n;
        else if (n < st.clients && !st.primed) st.clients = n;
      }
    }
  }
  st.lastNow = now;
  st.primed = true;
  return out;
}
