import { Color } from 'three';
import type { BufferAttribute } from 'three';
import type { UniverseState } from './types.ts';
import { ORBIT_C, TAU } from '../palette.ts';
import { DOWN_DIM } from './tuning.ts';
import { dimOf } from './focus.ts';

const tmpCol = new Color();

export function updateTrails(uni: UniverseState): void {
  const B = uni.bodies;
  const P = uni.trailPos;
  const C = uni.trailCol;
  let o = 0;
  for (const i of uni.trailIdx) {
    const b = B[i];
    const p = B[b.parent];
    const lift = b.halo ? b.lift0 : b.lift;
    const cx = p.pos.x + b.nx.x * lift;
    const cy = p.pos.y + b.nx.y * lift;
    const cz = p.pos.z + b.nx.z * lift;
    const dir = b.omega < 0 ? 1 : -1; // trail lies behind the direction of motion
    const d = dimOf(uni, i) * (b.e.status === 'down' ? DOWN_DIM : 1);
    // Body colour washed towards the orbit tint: related to its body, quieter than any link.
    const base = (b.kind === 'agent' ? 0.55 : b.kind === 'device' ? 0.2 : 0.3) * d;
    // The agent draws only its wake (a full ring around a whole galaxy would read as its outline); the
    // small device orbits round the sun keep only a whisper of their full circle.
    const floor = b.kind === 'agent' ? 0 : b.kind === 'device' ? 0.07 : 0.14;
    tmpCol.copy(b.color).lerp(ORBIT_C, 0.55);
    const segs = uni.q.trailSegs;
    const tr = tmpCol.r;
    const tg = tmpCol.g;
    const tb = tmpCol.b;
    // Each point is written twice (end of one segment, start of the next) straight into the output array, instead
    // of being carried in locals across iterations: V8 boxes loop-carried doubles on the heap every iteration,
    // which made this loop ~40% of all per-frame garbage (a minor GC about once a second).
    for (let s = 0; s <= segs; s++) {
      const a = b.ang + dir * (s / segs) * TAU;
      const ca = Math.cos(a) * b.r;
      const sa = Math.sin(a) * b.r;
      const x = cx + b.ax.x * ca + b.bx.x * sa;
      const y = cy + b.ax.y * ca + b.bx.y * sa;
      const z = cz + b.ax.z * ca + b.bx.z * sa;
      if (s > 0) {
        const u = (s - 0.5) / segs;
        const f = base * (floor + (1 - floor) * (1 - u) * (1 - u) * (1 - u));
        P[o + 3] = x;
        P[o + 4] = y;
        P[o + 5] = z;
        C[o] = C[o + 3] = tr * f;
        C[o + 1] = C[o + 4] = tg * f;
        C[o + 2] = C[o + 5] = tb * f;
        o += 6;
      }
      if (s < segs) {
        // Start of the next segment.
        P[o] = x;
        P[o + 1] = y;
        P[o + 2] = z;
      }
    }
  }
  (uni.trailGeo.getAttribute('position') as BufferAttribute).needsUpdate = true;
  (uni.trailGeo.getAttribute('color') as BufferAttribute).needsUpdate = true;
}
