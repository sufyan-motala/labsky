// Deterministic randomness and colour helpers: every layout decision is seeded by entity id,
// so the universe looks identical after a reload.
import { Color } from 'three';
import { SCENE_STATUS } from './palette-hex.ts';
import type { Category, Entity } from '@labsky/model';

/** FNV-1a, 32 bit. */
export function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export type Rng = () => number;

/** mulberry32: tiny, fast, good enough for layout. */
export function rng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Approximate standard normal (Irwin-Hall of 4). */
export function gauss(r: Rng): number {
  return (r() + r() + r() + r() - 2) * 1.732;
}

// Category palette: saturated enough to read through bloom, distinct at small sizes.
const CAT: Record<Category, string> = {
  media: '#ff6f9a',
  ai: '#b98cff',
  network: '#45d4ff',
  monitor: '#ffd166',
  storage: '#6f8fff',
  home: '#62e69c',
  web: '#ff9a52',
  data: '#2fe3d0',
  infra: '#a9b8d0',
};
const DEFAULT = '#9fb6dc';

/** Galaxy tints, assigned so neighbouring hosts never share one. */
// No violet (lavender is reserved for agents, so an agent never blends into the galaxy it patrols) and no
// gold (the sun's colour).
export const GALAXY = ['#62c8ff', '#bcd7ff', '#46e0c0', '#ff7ab8', '#ffb35c', '#7f95ff', '#9cff8a', '#ff8a6a'];

export const STATUS = {
  warn: new Color(SCENE_STATUS.warn),
  crit: new Color(SCENE_STATUS.crit),
  down: new Color(SCENE_STATUS.down),
};

const cache = new Map<string, Color>();
export function catColor(c: Category | undefined): Color {
  const key = c || '';
  let col = cache.get(key);
  if (!col) {
    col = new Color(c ? CAT[c] || DEFAULT : DEFAULT);
    cache.set(key, col);
  }
  return col;
}

/** Writes the display colour (category, overridden by status) into `out`; returns glow intensity. */
export function bodyColor(e: Entity, out: Color, dim: boolean): number {
  out.copy(catColor(e.category));
  let glow = 1;
  switch (e.status) {
    case 'warn':
      out.lerp(STATUS.warn, 0.8);
      glow = 1.6;
      break;
    case 'crit':
      out.copy(STATUS.crit);
      glow = 2.4;
      break;
    case 'down':
      out.copy(STATUS.down);
      glow = 0.12;
      break;
    case 'unknown':
      out.multiplyScalar(0.45);
      glow = 0.4;
      break;
  }
  if (dim) {
    out.multiplyScalar(0.35);
    glow *= 0.3;
  }
  return glow;
}

export const clamp = (v: number, a: number, b: number) => (v < a ? a : Math.min(v , b));
