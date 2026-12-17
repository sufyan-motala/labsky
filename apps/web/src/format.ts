// Pure formatters for the HUD (no DOM): byte/bit rates, power, durations, latency and server-zone clock times.

/** Downloads and disk rates are bytes per second, always with an explicit "/s". Network throughput is bits (fmtBitRate). */
export function fmtRate(bytesPerSec: number): string {
  return fmtBytes(bytesPerSec) + '/s';
}

/** Network throughput (WAN, links) in bits per second with decimal prefixes, as routers and Grafana print it: 1_250_000 B/s -> "10 Mb/s". */
export function fmtBitRate(bytesPerSec: number, short = false): string {
  return scaled(bytesPerSec * 8, 1000, BITS, short) + '/s';
}

/** `short` drops the decimal from 10 up (header: "11 KB/s" rather than "11.0 KB/s"). */
export function fmtBytes(b: number, short = false): string {
  return scaled(b, 1024, BYTES, short);
}

const BITS = ['b', 'kb', 'Mb', 'Gb', 'Tb'];
const BYTES = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** `n` in the largest unit below `base`, judged on the printed (rounded) digits: 1023.96 KB is "1.0 MB", not "1024 KB". */
function scaled(n: number, base: number, u: string[], short: boolean): string {
  let i = 0;
  while (n >= base && i < u.length - 1) {
    n /= base;
    i++;
  }
  let s = digits(n, i, short);
  if (i < u.length - 1 && Number(s) >= base) s = digits((n /= base), ++i, short);
  return s + ' ' + u[i];
}

/** One decimal below 100 (10 when short), none in the base unit; 99.96 prints "100", never "100.0". */
function digits(n: number, i: number, short: boolean): string {
  if (i === 0) return n.toFixed(0);
  const s = n.toFixed(1);
  return Number(s) >= (short ? 10 : 100) ? n.toFixed(0) : s;
}

// Times are shown 12-hour in the SERVER's time zone (its TZ), so a wall kiosk with a stray browser zone still agrees.
let fmtSec: Intl.DateTimeFormat | null = null;
let fmtMin: Intl.DateTimeFormat | null = null;
let fmtZone: Intl.DateTimeFormat | null = null;
let fmtFor = '\0';
export function formats(tz: string): void {
  if (tz === fmtFor) return;
  fmtFor = tz;
  const base = { timeZone: tz || undefined, hour12: true } as const;
  try {
    fmtSec = new Intl.DateTimeFormat('en-US', { ...base, hour: 'numeric', minute: '2-digit', second: '2-digit' });
    fmtMin = new Intl.DateTimeFormat('en-US', { ...base, hour: 'numeric', minute: '2-digit' });
    fmtZone = new Intl.DateTimeFormat('en-US', { timeZone: tz || undefined, timeZoneName: 'short' });
  } catch {
    formats(''); // unknown zone name: fall back to the browser's
  }
}
export const hms = (t: number) => fmtSec!.format(t);
export const hm = (t: number) => fmtMin!.format(t);
formats('');
export const zoneAbbr = (t: number) =>
  fmtZone!.formatToParts(t).find((p) => p.type === 'timeZoneName')?.value ?? 'local';

export function fmtWatts(w: number): string {
  const r = Math.round(w);
  if (r < 1000 || Number.isNaN(r)) return r + ' W'; // 999.6 W rounds to 1000: that is printed as 1.0 kW
  const s = (w / 1000).toFixed(1);
  return (Number(s) >= 10 ? (w / 1000).toFixed(0) : s) + ' kW';
}

export function fmtDur(s: number): string {
  if (s >= 86400) return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
  if (s >= 3600) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  return Math.floor(s / 60) + 'm';
}

/** Contract says seconds; values above 30 are almost certainly milliseconds from a sloppy adapter. */
export function fmtLatency(v: number): string {
  const ms = v > 30 ? v : v * 1000;
  return Math.round(ms) >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms';
}
