// Ancestry and spotlight helpers shared by every per-frame module.
import type { Body, UniverseState } from './types.ts';
import { MAX_DEPTH, SMALL_BODY } from './tuning.ts';

/** Index of the host (galaxy) body body `i` lives in, or -1. */
export function hostOf(B: Body[], i: number): number {
  for (let d = 0; i >= 0 && d < MAX_DEPTH; d++) {
    if (B[i].kind === 'host') return i;
    i = B[i].parent;
  }
  return -1;
}

/** True when `b` is a (grand)child of body `root`. */
export function isUnder(B: Body[], b: Body, root: number): boolean {
  let p = b.parent;
  for (let i = 0; p >= 0 && i < MAX_DEPTH; i++) {
    if (p === root) return true;
    p = B[p].parent;
  }
  return false;
}

/**
 * Spotlight focus: the subject and its children stay lit, its parent steps back a little, and the rest
 * of the sky dims hard, so a small moon is not drowned by a big sibling.
 */
export function dimOf(uni: UniverseState, i: number): number {
  const sp = uni.spotlit;
  if (uni.focus <= 0 || sp < 0) return 1;
  const B = uni.bodies;
  if (i === sp || B[i].parent === sp || (uni.spotHost === sp && hostOf(B, i) === sp)) return 1;
  // Small subjects (moons, probes) need the neighbourhood much quieter than a planet or galaxy does.
  const k = B[sp].size < SMALL_BODY && B[sp].kind !== 'agent' ? 0.86 : 0.72;
  return 1 - k * uni.focus;
}
