// Network links: curved light paths (line segments) and the packets travelling along them.
import { Vector3 } from 'three';
import type { BufferAttribute } from 'three';
import type { UniverseState } from './types.ts';
import { WARM } from '../palette.ts';
import { ctrl } from '../math.ts';

const tmpC = new Vector3();

export function updateLinks(uni: UniverseState): void {
  const B = uni.bodies;
  const lp = uni.linePos;
  for (let e = 0; e < uni.edges.length; e++) {
    const ed = uni.edges[e];
    const a = B[ed.a].pos;
    const b = B[ed.b].pos;
    ctrl(a, b, tmpC);
    // The curve is evaluated inline, once per point (each shared by two segments), with no calls taking doubles:
    // a double passed to a function that V8 does not inline is boxed on the heap, and this runs thousands of
    // times a frame.
    const segs = uni.q.edgeSegs;
    const cx = tmpC.x;
    const cy = tmpC.y;
    const cz = tmpC.z;
    const base = e * segs * 6;
    for (let sgi = 0; sgi <= segs; sgi++) {
      const u = sgi / segs;
      const v = 1 - u;
      const w0 = v * v;
      const w1 = 2 * v * u;
      const w2 = u * u;
      const x = a.x * w0 + cx * w1 + b.x * w2;
      const y = a.y * w0 + cy * w1 + b.y * w2;
      const z = a.z * w0 + cz * w1 + b.z * w2;
      if (sgi > 0) {
        const o = base + (sgi - 1) * 6 + 3;
        lp[o] = x;
        lp[o + 1] = y;
        lp[o + 2] = z;
      }
      if (sgi < segs) {
        const o = base + sgi * 6;
        lp[o] = x;
        lp[o + 1] = y;
        lp[o + 2] = z;
      }
    }
  }
  (uni.lineGeo.getAttribute('position') as BufferAttribute).needsUpdate = true;
}

/** Packets on links, one glow slot each from `k`; returns the next free slot. */
export function writePackets(uni: UniverseState, t: number, k: number): number {
  const B = uni.bodies;
  const gs = uni.glowSize;
  const gp = uni.glowPos;
  const gc = uni.glowCol;
  const edgeDim = 1 - 0.5 * uni.focus;
  for (let p = 0; p < uni.q.packets; p++, k++) {
    const pk = uni.pkts[p];
    if (!pk) {
      gs[k] = 0;
      continue;
    }
    const ed = uni.edges[pk.edge];
    const a = B[ed.a].pos;
    const b = B[ed.b].pos;
    let u = (pk.phase + (t + ed.warp) * pk.speed) % 1;
    if (pk.rev) u = 1 - u;
    ctrl(a, b, tmpC);
    const v = 1 - u;
    const w0 = v * v;
    const w1 = 2 * v * u;
    const w2 = u * u;
    const f = Math.sin(u * Math.PI);
    const c = pk.rev ? WARM : ed.color;
    const inten = 0.75 * f * edgeDim * (1 + 1.2 * ed.heat);
    const o = k * 3;
    gp[o] = a.x * w0 + tmpC.x * w1 + b.x * w2;
    gp[o + 1] = a.y * w0 + tmpC.y * w1 + b.y * w2;
    gp[o + 2] = a.z * w0 + tmpC.z * w1 + b.z * w2;
    gc[o] = c.r * inten;
    gc[o + 1] = c.g * inten;
    gc[o + 2] = c.b * inten;
    gs[k] = Math.max(0.3, 4 * uni.wpp) * (1 + 0.8 * ed.heat);
  }
  return k;
}
