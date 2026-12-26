// Pure scene maths: no WebGL, no scene state, no allocation (callers pass `out` vectors). Testable under node.
import { Vector3 } from 'three';
import { clamp } from './util.ts';

const UP = new Vector3(0, 1, 0);

/** Kinds the layout knows how to place; anything else is treated as a planet-like body. */
export const KNOWN = new Set(['core', 'host', 'stack', 'service', 'device', 'client', 'disk', 'agent', 'probe']);
/** Kinds laid out by their own rule, ranked only among themselves unless they are moons. */
export const OWN_GROUP = new Set(['disk', 'client', 'device', 'probe', 'agent']);

/** Whether a body is a moon on its parent's shells, which moons of every kind share (place.ts orbitElsewhere). */
export function isMoon(kind: string, parentKind: string): boolean {
  return (
    parentKind !== 'core' && parentKind !== 'host' && parentKind !== 'device' && kind !== 'agent' && kind !== 'client'
  );
}

/** Sibling group for rank/count: kinds laid out by their own rule are ranked among themselves, moons all together. */
export function group(kind: string, parentKind: string): string {
  return OWN_GROUP.has(kind) && !isMoon(kind, parentKind) ? kind : 'o';
}

/** Body radius from a byte count: `base` at `unit` bytes, +`step` per doubling, at most `max` doublings; 0 when absent. */
export function logSize(bytes: number | undefined, unit: number, base: number, step: number, max: number): number {
  if (!bytes || bytes <= 0) return 0;
  return base + step * clamp(Math.log2(bytes / unit), 0, max);
}

/** Quadratic Bezier control point: the chord midpoint lifted by 16% of the chord length, so links arc upward. */
export function ctrl(a: Vector3, b: Vector3, out: Vector3): void {
  const d = a.distanceTo(b);
  out
    .addVectors(a, b)
    .multiplyScalar(0.5)
    .addScaledVector(UP, d * 0.16);
}

/** Point at u (0..1) on the quadratic Bezier a -> c -> b, written into `out`. */
export function bez(a: Vector3, c: Vector3, b: Vector3, u: number, out: Vector3): void {
  const v = 1 - u;
  const w0 = v * v;
  const w1 = 2 * v * u;
  const w2 = u * u;
  out.set(a.x * w0 + c.x * w1 + b.x * w2, a.y * w0 + c.y * w1 + b.y * w2, a.z * w0 + c.z * w1 + b.z * w2);
}

/** Quadratic ease in/out on 0..1. */
export function easeInOut(u: number): number {
  return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
}

// ---- Camera / label maths. `tan` is tan(fov / 2); callers measure `dist` (camera to body) themselves.

/** Camera distance at which the whole universe (`extent`) fits, for elevation `elev` and viewport aspect. */
export function overviewDist(extent: number, elev: number, aspect: number, tan: number): number {
  const a = Math.max(0.5, aspect);
  return Math.max(extent / (tan * a), (extent * (Math.sin(elev) + 0.3)) / tan) * 1.04;
}

/** Normalised device x (-1..1) to CSS px. */
export function ndcToX(x: number, w: number): number {
  return ((x + 1) / 2) * w;
}

/** Normalised device y (-1..1, up) to CSS px (down). */
export function ndcToY(y: number, h: number): number {
  return ((1 - y) / 2) * h;
}

/** On-screen radius (CSS px) of a body of world `size`: uScale is the point-size scale, pr the pixel ratio. */
export function screenRadius(size: number, uScale: number, pr: number, dist: number): number {
  return (size * uScale) / pr / Math.max(1, dist);
}

/** On-screen radius (CSS px) of a world-space `radius` seen at `dist` through a viewport `h` px tall. */
export function discRadiusPx(radius: number, h: number, tan: number, dist: number): number {
  return (radius * h) / (2 * tan * Math.max(1, dist));
}
