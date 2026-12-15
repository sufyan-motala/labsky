// DNS sparks: emitted at a rate proportional to qps (log), blocked share tinted red; a fixed ring buffer.
import type { SparkPool, UniverseState } from './types.ts';
import { MAX_SPARKS, SPARK_C, SPARK_LIFE, TAU } from '../palette.ts';
import { STATUS, clamp } from '../util.ts';
import { dimOf } from './focus.ts';

/** Claims the next ring slot (overwriting the oldest spark) and gives it a random direction on the unit sphere. */
export function emitSpark(p: SparkPool, bi: number, blocked: number): void {
  const s = p.spCur;
  p.spCur = (p.spCur + 1) % MAX_SPARKS;
  p.spBody[s] = bi;
  p.spAge[s] = 0;
  const z = Math.random() * 2 - 1;
  const th = Math.random() * TAU;
  const q = Math.sqrt(1 - z * z);
  p.spDir[s * 3] = Math.cos(th) * q;
  p.spDir[s * 3 + 1] = z;
  p.spDir[s * 3 + 2] = Math.sin(th) * q;
  p.spRed[s] = Math.random() < blocked ? 1 : 0;
}

/** Sparks per second for a body answering `qps` queries per second (log-compressed, capped). */
export function sparkRate(qps: number): number {
  return clamp(1.5 + 4 * Math.log10(1 + qps), 0, 22);
}

export function emitSparks(uni: UniverseState, dt: number): void {
  const B = uni.bodies;
  for (const bi of uni.sparkers) {
    const b = B[bi];
    b.sparkAcc += dt * sparkRate(b.qps);
    while (b.sparkAcc >= 1) {
      b.sparkAcc -= 1;
      emitSpark(uni, bi, b.blocked);
    }
  }
}

/** MAX_SPARKS slots from `k`; returns the next free slot. */
export function writeSparks(uni: UniverseState, dt: number, k: number): number {
  const B = uni.bodies;
  const gs = uni.glowSize;
  const gp = uni.glowPos;
  const gc = uni.glowCol;
  for (let s = 0; s < MAX_SPARKS; s++, k++) {
    const bi = uni.spBody[s];
    if (bi < 0 || bi >= B.length) {
      gs[k] = 0;
      continue;
    }
    const age = (uni.spAge[s] += dt);
    if (age >= SPARK_LIFE) {
      uni.spBody[s] = -1;
      gs[k] = 0;
      continue;
    }
    const b = B[bi];
    const u = age / SPARK_LIFE;
    const dist = b.size * (1.3 + 5 * (1 - (1 - u) * (1 - u)));
    const c = uni.spRed[s] ? STATUS.crit : SPARK_C;
    const red = uni.spRed[s] === 1;
    const inten = (red ? 2.6 : 1.1) * (1 - u) * Math.min(1, u * 8) * dimOf(uni, bi);
    const o = k * 3;
    gp[o] = b.pos.x + uni.spDir[s * 3] * dist;
    gp[o + 1] = b.pos.y + uni.spDir[s * 3 + 1] * dist;
    gp[o + 2] = b.pos.z + uni.spDir[s * 3 + 2] * dist;
    gc[o] = c.r * inten;
    gc[o + 1] = c.g * inten;
    gc[o + 2] = c.b * inten;
    gs[k] = Math.max(0.16, b.size * 0.7) * (0.6 + 0.4 * (1 - u)) * (red ? 1.7 : 1);
  }
  return k;
}
