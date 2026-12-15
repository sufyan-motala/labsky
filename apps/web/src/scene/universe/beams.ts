// Beams: a light thread that draws itself behind an event comet, lingers, then fades.
import { Vector3 } from 'three';
import type { Color } from 'three';
import type { Beam, Comet, UniverseState } from './types.ts';
import { BEAMS, BEAM_PTS } from '../palette.ts';
import { clamp } from '../util.ts';
import { bez, easeInOut } from '../math.ts';
import { setGlow } from './glow.ts';

const tmpA = new Vector3();
const tmpD = new Vector3();

/** A free beam; failing that the oldest one (the thread nearest to fading anyway). */
export function pickBeam(beams: Beam[]): Beam | undefined {
  let b: Beam | undefined;
  for (const x of beams) if (!x.on) { b = x; break; }
  if (!b) for (const x of beams) if (!b || x.age > b.age) b = x;
  return b;
}

export function beam(uni: UniverseState, from: number, to: number, col: Color, c: Comet): void {
  const b = pickBeam(uni.beams);
  if (!b) return;
  b.on = true;
  b.from = from;
  b.to = to;
  b.age = 0;
  b.travel = c.dur;
  b.dur = c.dur + 2.2;
  b.color.copy(col);
  b.lift.copy(c.lift);
}

/** BEAM_PTS slots per beam from `k`; returns the next free slot. */
export function writeBeams(uni: UniverseState, dt: number, k: number): number {
  const B = uni.bodies;
  const gs = uni.glowSize;
  for (let bi = 0; bi < BEAMS; bi++) {
    const bm = uni.beams[bi];
    if (bm.on) {
      bm.age += dt;
      if (bm.age >= bm.dur) bm.on = false;
    }
    if (!bm.on) {
      for (let j = 0; j < BEAM_PTS; j++) gs[k++] = 0;
      continue;
    }
    const a = B[bm.from].pos;
    const b = B[bm.to].pos;
    tmpD.addVectors(a, b).multiplyScalar(0.5).add(bm.lift);
    const head = easeInOut(Math.min(1, bm.age / bm.travel));
    const env = Math.min(1, bm.age * 3) * (1 - clamp((bm.age - bm.travel - 0.6) / (bm.dur - bm.travel - 0.6), 0, 1));
    // Thread dots stay ~7 px wide whatever the zoom, so a beam reads from across the room.
    const sz = Math.max(0.1, 12 * uni.wpp);
    for (let j = 0; j < BEAM_PTS; j++, k++) {
      const u = j / (BEAM_PTS - 1);
      if (u > head) {
        gs[k] = 0;
        continue;
      }
      bez(a, tmpD, b, u, tmpA);
      const shimmer = 0.65 + 0.35 * Math.sin(u * 46 - bm.age * 9);
      const ends = Math.min(1, u * 8, (1 - u) * 8 + 0.4);
      setGlow(uni, k, tmpA.x, tmpA.y, tmpA.z, bm.color.r, bm.color.g, bm.color.b, sz * (0.8 + 0.4 * shimmer), 0.95 * env * shimmer * ends);
    }
  }
  return k;
}
