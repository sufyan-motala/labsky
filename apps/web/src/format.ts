// Pure formatters for the HUD (no DOM): byte/bit rates, power, durations, latency and server-zone clock times.

/** Downloads and disk rates are bytes per second, always with an explicit "/s". Network throughput is bits (fmtBitRate). */
export function fmtRate(bytesPerSec: number): string {
  return fmtBytes(bytesPerSec) + '/s';
}

/** Network throughput (WAN, links) in bits per second with decimal prefixes, as routers and Grafana print it: 1_250_000 B/s -> "10 Mb/s". */
export function fmtBitRate(bytesPerSec: number, short = false): string {
  const u = ['b', 'kb', 'Mb', 'Gb', 'Tb'];
  let n = bytesPerSec * 8;
  let i = 0;
  while (n >= 1000 && i < u.length - 1) {
    n /= 1000;
    i++;
  }
  return (n >= (short ? 10 : 100) || i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i] + '/s';
}

/** `short` drops the decimal from 10 up (header: "11 KB/s" rather than "11.0 KB/s"). */
export function fmtBytes(b: number, short = false): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return (b >= (short ? 10 : 100) || i === 0 ? b.toFixed(0) : b.toFixed(1)) + ' ' + u[i];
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
  return w >= 1000 ? (w / 1000).toFixed(w >= 10000 ? 0 : 1) + ' kW' : Math.round(w) + ' W';
}

export function fmtDur(s: number): string {
  if (s >= 86400) return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
  if (s >= 3600) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  return Math.floor(s / 60) + 'm';
}

/** Contract says seconds; values above 30 are almost certainly milliseconds from a sloppy adapter. */
export function fmtLatency(v: number): string {
  const ms = v > 30 ? v : v * 1000;
  return ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms';
}
