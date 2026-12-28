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

/** Rows asked for when the usual short page is not enough. Bounded: the store keeps 200 lines for all sources together. */
export const CATCH_UP_ROWS = 100;

/** Polls that may fail to get the long page before the short one has to do. */
const CATCH_UP_TRIES = 3;

/** One reading of a history. Call `commit` once the rest of the poll is in: until then the next poll offers it again. */
export interface Reading<T> {
  rows: T[];
  fresh: T[];
  commit: () => void;
}

/**
 * Reads the newest rows of one history that is listed newest first; one instance per history. Normally one short page.
 * When that page is full and even its oldest row is not `known`, more may have happened since the last poll than fits
 * on it (polls slow down while nobody watches, a source can be away for hours): ask for CATCH_UP_ROWS as well.
 */
export class NewestRows<T> {
  private failed = 0; // polls in a row that needed the long page and did not get it
  // What polls have read but not printed: its rows may have moved off the page, or been deleted, since. Newest first.
  private held: T[] = [];
  private blank = false; // the first poll found nothing, and nothing has been listed since
  private key: (row: T) => unknown;

  constructor(key: (row: T) => unknown) {
    this.key = key;
  }

  /**
   * `known` undefined = first poll: the caller only seeds, so the short page is enough. `rows` is the page. `fresh` is
   * what may be new: a long page reaches back past what the first poll saw, so beyond the short page's length a row
   * that is merely unseen is not new, and `known` must hold unless it is certain to be (see notAfter).
   *
   * undefined = nothing to go by this time; the caller leaves its markers alone, and the next poll tries again.
   */
  async read(
    page: (rows: number) => Promise<T[] | undefined>,
    size: number,
    known: ((row: T) => boolean) | undefined,
    signal: AbortSignal,
  ): Promise<Reading<T> | undefined> {
    const rows = await page(size);
    if (!rows) return undefined;
    // The oldest row decides, not any row: one known item can stay on top for good (Plex dates some in the future).
    // After an empty first answer a full page is as likely an old history that was not ready yet: no reaching further back.
    if (!known || this.blank || rows.length < size || known(rows[rows.length - 1]))
      return this.done(rows, rows, !known);
    let long: T[] | undefined;
    try {
      long = await page(CATCH_UP_ROWS);
    } catch (err) {
      // The poll itself was cut off: its result is thrown away, so nothing may be marked as seen.
      if (signal.aborted) throw err;
    }
    // Shorter than the short page = not a usable answer either.
    if (long && long.length >= rows.length)
      return this.done(
        long,
        long.filter((r, i) => i < size || !known(r)),
      );
    if (++this.failed >= CATCH_UP_TRIES) return this.done(rows, rows);
    this.hold(this.withHeld(rows));
    return undefined;
  }

  private done(rows: T[], fresh: T[], first = false): Reading<T> {
    const res = { rows: this.withHeld(rows), fresh: this.withHeld(fresh) };
    if (!first) this.hold(res.fresh); // a first poll only seeds: if it fails, the next one is the first
    return {
      ...res,
      commit: () => {
        this.failed = 0;
        this.held = [];
        this.blank = !rows.length && (first || this.blank);
      },
    };
  }

  /** Bounded, as the rest of the poll can keep failing for days. */
  private hold(rows: T[]): void {
    this.held = rows.slice(0, CATCH_UP_ROWS);
  }

  private withHeld(rows: T[]): T[] {
    if (!this.held.length) return rows;
    const keys = new Set(rows.map(this.key));
    return [...rows, ...this.held.filter((r) => !keys.has(this.key(r)))];
  }
}

/**
 * How far a history has been read, in the source's own clock: the newest of `mark` and the `times` on the page just
 * read. An empty page means everything that follows is new (0); undefined = no usable time yet.
 */
export const newestTime = (mark: number | undefined, times: (number | undefined)[]): number | undefined =>
  times.length ? times.reduce((m, t) => (t !== undefined && (m === undefined || t > m) ? t : m), mark) : (mark ?? 0);

/** Whether a row dated `t` may have been there at the last read. Without a date on either side: yes, it may. */
export const notAfter = (t: number | undefined, mark: number | undefined): boolean =>
  t === undefined || mark === undefined || t <= mark;

/**
 * How long the line for something that just ended waits for its row in the source's history. A restarted server prints
 * that row, and pages only recognise the line as one they have if its time and text are the same.
 */
export const ROW_WAIT_MS = 30_000;

/** Lines in the order they happened: the page draws only the tail of a burst. No time = now = last. */
export const oldestFirst = (events: NewEvent[]): NewEvent[] =>
  events.toSorted((a, b) => (a.ts ?? Number.MAX_VALUE) - (b.ts ?? Number.MAX_VALUE));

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

/**
 * The rows of the last hour, gathered over the polls: more can happen in an hour than one page lists. Rows dated in the
 * future (a clock that runs ahead) are kept but not counted until their time comes: counted at once, every digest until
 * then would count them again; dropped, they would be lost once they are off the page.
 */
export class LastHour<T> {
  private kept = new Map<unknown, T>();
  private key: (row: T) => unknown;
  private at: (row: T) => number | undefined;

  constructor(key: (row: T) => unknown, at: (row: T) => number | undefined) {
    this.key = key;
    this.at = at;
  }

  /** Takes in the rows a poll read (the latest version of a row wins) and returns all of the last hour's. */
  add(rows: T[], now = Date.now()): T[] {
    for (const r of rows) this.kept.set(this.key(r), r);
    for (const [k, r] of this.kept) {
      const t = this.at(r);
      if (t === undefined || t <= now - HOUR_MS) this.kept.delete(k);
    }
    return [...this.kept.values()].filter((r) => (this.at(r) as number) <= now + 60_000);
  }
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
