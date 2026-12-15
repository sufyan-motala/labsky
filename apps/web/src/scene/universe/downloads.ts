// Download packets: a fixed pool pouring from the internet gateway into the bodies that report `dl`.
import { Vector3 } from 'three';
import type { Body, UniverseState } from './types.ts';
import { DL_C } from '../palette.ts';
import { clamp } from '../util.ts';
import { MAX_DL_BODIES } from './tuning.ts';
import { dimOf } from './focus.ts';

const tmpC = new Vector3();
const UP = new Vector3(0, 1, 0);

// Sort comparator hoisted out of assignDownloads so refresh() does not build a closure per call.
let dlBodies: Body[] = [];
function byDlDesc(a: number, b: number): number {
  return dlBodies[b].dl - dlBodies[a].dl;
}

/** Download packets: a fixed pool shared by the downloading bodies, more for faster downloads. */
export function assignDownloads(uni: UniverseState): void {
  const L = uni.dlList;
  dlBodies = uni.bodies;
  L.sort(byDlDesc);
  if (L.length > MAX_DL_BODIES) L.length = MAX_DL_BODIES;
  let sum = 0;
  for (const i of L) sum += clamp(Math.log10(uni.bodies[i].dl / 2e4), 0.4, 4);
  let k = 0;
  for (const i of L) {
    const w = clamp(Math.log10(uni.bodies[i].dl / 2e4), 0.4, 4);
    const n = Math.round(clamp((uni.q.downloads * w) / Math.max(sum, 4), 10, 70));
    for (let j = 0; j < n && k < uni.q.downloads; j++) uni.dlBody[k++] = i;
  }
  for (; k < uni.q.downloads; k++) uni.dlBody[k] = -1;
}
/** One slot per pool packet from `k`; returns the next free slot. */
export function writeDownloads(uni: UniverseState, t: number, k: number): number {
  const B = uni.bodies;
  const gs = uni.glowSize;
  const gp = uni.glowPos;
  const gc = uni.glowCol;
  const gw = uni.gateway;
  for (let p = 0; p < uni.q.downloads; p++, k++) {
    const bi = uni.dlBody[p];
    if (bi < 0) {
      gs[k] = 0;
      continue;
    }
    const b = B[bi].pos;
    const u = (uni.dlPhase[p] + t * uni.dlSpeed[p]) % 1;
    tmpC
      .addVectors(gw, b)
      .multiplyScalar(0.5)
      .addScaledVector(UP, gw.distanceTo(b) * 0.08);
    // Bezier + glow write inlined into the typed arrays: doubles handed to non-inlined calls are boxed per call.
    const v = 1 - u;
    const w0 = v * v;
    const w1 = 2 * v * u;
    const w2 = u * u;
    const spread = Math.sin(u * Math.PI) * 1.6;
    const f = Math.min(1, u * 10) * Math.min(1, (1 - u) * 12) * dimOf(uni, bi);
    const inten = 0.75 * f;
    const o = k * 3;
    gp[o] = gw.x * w0 + tmpC.x * w1 + b.x * w2 + uni.dlOff[p * 3] * spread;
    gp[o + 1] = gw.y * w0 + tmpC.y * w1 + b.y * w2 + uni.dlOff[p * 3 + 1] * spread;
    gp[o + 2] = gw.z * w0 + tmpC.z * w1 + b.z * w2 + uni.dlOff[p * 3 + 2] * spread;
    gc[o] = DL_C.r * inten;
    gc[o + 1] = DL_C.g * inten;
    gc[o + 2] = DL_C.b * inten;
    gs[k] = 0.22 + 0.3 * (1 - u);
  }
  return k;
}
