// Server-side rounding of noisy numbers, so a value that moves by less than the screen can show is "unchanged"
// and never costs a delta. Every rule below is chosen to be invisible in the HUD (see apps/web/src/hud.ts).
import type { Edge, Entity } from '@labsky/model';

/** 0..1 utilisation fractions: the HUD prints whole percent and draws bars; 0.5% steps are below that. */
const FRACTIONS = new Set(['cpu', 'mem', 'gpu', 'gpuMem', 'disk', 'blocked']);
/** Rates and sizes: printed with 3 significant digits at most (fmtRate/fmtBytes), so 3 are kept. */
const SIG3 = new Set([
  'rx',
  'tx',
  'dl',
  'qps',
  'load',
  'power',
  'latency',
  'memBytes',
  'memTotal',
  'used',
  'size',
  'temp',
]);

export function q3(v: number): number {
  return v === 0 || !Number.isFinite(v) ? v : Number(v.toPrecision(3));
}

export function quantiseMetric(key: string, v: number): number {
  if (FRACTIONS.has(key)) return Math.round(v * 200) / 200;
  if (SIG3.has(key)) return q3(v);
  // The HUD shows uptime as Xm / Xh Ym / Xd Xh: flooring to a minute is lossless and stops it changing every poll.
  if (key === 'uptime') return Math.floor(v / 60) * 60;
  return v;
}

/** Same entity with noisy metrics rounded (returns the input untouched when it has none). */
export function quantiseEntity(e: Entity): Entity {
  if (!e.metrics) return e;
  const metrics: Record<string, number> = {};
  for (const [k, v] of Object.entries(e.metrics)) metrics[k] = quantiseMetric(k, v);
  return { ...e, metrics };
}

export function quantiseEdge(e: Edge): Edge {
  return e.rate == null ? e : { ...e, rate: q3(e.rate) };
}
