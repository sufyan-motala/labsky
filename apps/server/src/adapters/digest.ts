// Seeding and digests shared by the history-backed adapters. Everything here only restates what a source's own
// history says (real timestamps, real counts): nothing is invented, and zero counts produce no line.
import type { NewEvent } from '../store.ts';

/** How many history items a first poll may replay into the log, per source. */
export const SEED_MAX = 3;
export const HOUR_MS = 3600 * 1000;

/** The newest `max` items of `items` (newest first by `ts`), returned oldest first so they print in order. */
export function newestOf<T extends { ts?: number }>(items: T[], max = SEED_MAX): T[] {
  return items
    .filter((i) => i.ts !== undefined && Number.isFinite(i.ts))
    .sort((a, b) => (b.ts as number) - (a.ts as number))
    .slice(0, max)
    .reverse();
}

/** ISO string / unix seconds -> ms epoch; undefined when it is not a usable time. */
export function toMs(v: string | number | null | undefined, unit: 's' | 'ms' = 'ms'): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = typeof v === 'number' ? (unit === 's' ? v * 1000 : v) : Date.parse(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** "sonarr: 1 downloaded, 2 grabbed in the last hour" from [count, word] pairs; null when every count is zero. */
export function digestText(label: string, parts: [number, string][]): string | null {
  const shown = parts.filter(([n]) => n > 0).map(([n, w]) => `${n} ${w}`);
  return shown.length ? `${label}: ${shown.join(', ')} in the last hour` : null;
}

/** Fires at most once per hour, the first time one hour after it was created (the seeded lines cover the first hour). */
export class HourlyGate {
  private next: number;
  constructor(now = Date.now()) {
    this.next = now + HOUR_MS;
  }
  due(now = Date.now()): boolean {
    if (now < this.next) return false;
    this.next = now + HOUR_MS;
    return true;
  }
}

export const digestEvent = (source: string, text: string, target?: string): NewEvent => ({
  source,
  level: 'info',
  text,
  ...(target ? { target } : {}),
});
