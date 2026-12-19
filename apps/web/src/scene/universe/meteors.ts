// Meteor shower: DNS queries a server blocked, drawn as meteors falling from the internet gateway (the sky's edge)
// toward that server and burning up before they reach it: the blocked request never got in. The rate follows the
// blocked queries per second (qps x blocked share, log-compressed); a quiet resolver drops one now and then, a busy
// ad-blocker rains. Fixed pool of glow slots; a spawn with no free slot is dropped (never cut a meteor mid-flight).
import type { MeteorPool, UniverseState } from './types.ts';
import { MAX_METEORS, METEOR_C, METEOR_HEAD, METEOR_TAIL } from '../palette.ts';
import { clamp } from '../util.ts';
import { dimOf } from './focus.ts';

/** Fraction of the gateway -> body path one tail spans. */
const TAIL_SPAN = 0.09;
/** Last share of a meteor's life spent flaring as it burns up. */
const BURN = 0.22;

/** Meteors per second for a server blocking `bps` queries per second (0 when it blocks nothing; log-compressed, capped). */
export function meteorRate(bps: number): number {
  return bps > 0 ? clamp(0.3 + 1.3 * Math.log10(1 + bps), 0, 5) : 0;
}

/**
 * Claims a free slot for a meteor aimed at body `bi`, starting `spread` world units around the gateway. Returns the
 * slot, or -1 when every slot is in flight (the spawn is dropped).
 */
export function emitMeteor(p: MeteorPool, bi: number, spread: number): number {
  for (let n = 0; n < MAX_METEORS; n++) {
    const s = (p.mtCur + n) % MAX_METEORS;
    if (p.mtBody[s] >= 0) continue;
    p.mtCur = (s + 1) % MAX_METEORS;
    p.mtBody[s] = bi;
    p.mtAge[s] = 0;
    p.mtDur[s] = 1.1 + Math.random() * 0.7;
    // Burns up somewhere between 55% and 85% of the way in: never arrives.
    p.mtEnd[s] = 0.55 + Math.random() * 0.3;
    p.mtOff[s * 3] = (Math.random() * 2 - 1) * spread;
    p.mtOff[s * 3 + 1] = (Math.random() * 2 - 1) * spread;
    p.mtOff[s * 3 + 2] = (Math.random() * 2 - 1) * spread;
    return s;
  }
  return -1;
}

/** Spawns meteors for the DNS bodies (the spark emitters) that report a blocked share. */
export function emitMeteors(uni: UniverseState, dt: number): void {
  const B = uni.bodies;
  for (const bi of uni.sparkers) {
    const b = B[bi];
    b.meteorAcc += dt * meteorRate(b.qps * b.blocked);
    while (b.meteorAcc >= 1) {
      b.meteorAcc -= 1;
      emitMeteor(uni, bi, uni.gwSize * 0.9);
    }
  }
}

/** Where along its path (0 = gateway, 1 = the body) a meteor's head is at life fraction `p`. */
export function meteorReach(p: number, end: number): number {
  return clamp(p, 0, 1) * end;
}

/** MAX_METEORS * METEOR_TAIL slots from `k`; returns the next free slot. */
export function writeMeteors(uni: UniverseState, dt: number, k: number): number {
  const B = uni.bodies;
  const gs = uni.glowSize;
  const gp = uni.glowPos;
  const gc = uni.glowCol;
  const gw = uni.gateway;
  for (let s = 0; s < MAX_METEORS; s++) {
    const bi = uni.mtBody[s];
    let live = bi >= 0 && bi < B.length;
    let p = 0;
    if (live) {
      p = (uni.mtAge[s] += dt) / uni.mtDur[s];
      if (p >= 1) live = false;
    }
    if (!live) {
      if (bi >= 0) uni.mtBody[s] = -1;
      for (let j = 0; j < METEOR_TAIL; j++, k++) gs[k] = 0;
      continue;
    }
    const b = B[bi].pos;
    const sx = gw.x + uni.mtOff[s * 3];
    const sy = gw.y + uni.mtOff[s * 3 + 1];
    const sz = gw.z + uni.mtOff[s * 3 + 2];
    const head = meteorReach(p, uni.mtEnd[s]);
    // Burning up: the head swells and whitens while the tail shrinks back into it.
    const burn = p > 1 - BURN ? (p - (1 - BURN)) / BURN : 0;
    const span = TAIL_SPAN * (1 - burn);
    const fade = Math.min(1, p * 8) * dimOf(uni, bi);
    // Sizes are world units: the gateway is far behind the universe, so a fixed size would vanish there. Grow from the
    // gateway's own scale (reads as a fixed few pixels at its distance) to a few pixels at the focus distance.
    const gwS = uni.gwSize * 0.14;
    const bodyS = 10 * uni.wpp;
    for (let j = 0; j < METEOR_TAIL; j++, k++) {
      const f = j / METEOR_TAIL; // 0 = head
      const u = head - f * span;
      if (u < 0) {
        gs[k] = 0;
        continue;
      }
      const tail = 1 - f;
      const inten = (j === 0 ? 1.6 + 2.4 * burn * (1 - burn) * 4 : 1.1 * tail * tail) * fade * (1 - burn * burn);
      const o = k * 3;
      gp[o] = sx + (b.x - sx) * u;
      gp[o + 1] = sy + (b.y - sy) * u;
      gp[o + 2] = sz + (b.z - sz) * u;
      gc[o] = (METEOR_HEAD.r + (METEOR_C.r - METEOR_HEAD.r) * f) * inten;
      gc[o + 1] = (METEOR_HEAD.g + (METEOR_C.g - METEOR_HEAD.g) * f) * inten;
      gc[o + 2] = (METEOR_HEAD.b + (METEOR_C.b - METEOR_HEAD.b) * f) * inten;
      const base = gwS + (bodyS - gwS) * u;
      gs[k] = j === 0 ? base * (1 + 2.2 * burn) : base * 0.8 * (0.35 + 0.65 * tail);
    }
  }
  return k;
}
