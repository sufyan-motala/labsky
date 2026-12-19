// Beams: a light thread that draws itself behind an event comet, lingers, then fades.
import { Vector3 } from 'three';
import type { Color } from 'three';
import type { Beam, Comet, UniverseState } from './types.ts';
import { BEAMS, BEAM_PTS } from '../palette.ts';
import { clamp } from '../util.ts';
import { easeInOut } from '../math.ts';
import { TOOL_RGB, pulseGain, pulsePos } from './pulses.ts';

const tmpD = new Vector3();

/** A free beam; failing that the oldest one (the thread nearest to fading anyway). */
export function pickBeam(beams: Beam[]): Beam | undefined {
  let b: Beam | undefined;
  for (const x of beams)
    if (!x.on) {
      b = x;
      break;
    }
  if (!b) for (const x of beams) if (!b || x.age > b.age) b = x;
  return b;
}

export function beam(uni: UniverseState, from: number, to: number, col: Color, c: Comet, tool = 0): void {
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
  b.tool = tool;
}

/** BEAM_PTS slots per beam from `k`; returns the next free slot. */
export function writeBeams(uni: UniverseState, dt: number, k: number): number {
  const B = uni.bodies;
  const gs = uni.glowSize;
  const gp = uni.glowPos;
  const gc = uni.glowCol;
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
    // Bezier and glow write are inlined straight into the typed arrays: doubles passed to non-inlined calls
    // (bez, setGlow) are boxed on the heap, ~BEAMS * BEAM_PTS times a frame.
    const ax = a.x;
    const ay = a.y;
    const az = a.z;
    const bx = b.x;
    const by = b.y;
    const bz = b.z;
    const cx = tmpD.x;
    const cy = tmpD.y;
    const cz = tmpD.z;
    const cr = bm.color.r;
    const cg = bm.color.g;
    const cb = bm.color.b;
    const age = bm.age;
    const k0 = k;
    for (let j = 0; j < BEAM_PTS; j++, k++) {
      const u = j / (BEAM_PTS - 1);
      if (u > head) {
        gs[k] = 0;
        continue;
      }
      const v = 1 - u;
      const w0 = v * v;
      const w1 = 2 * v * u;
      const w2 = u * u;
      const shimmer = 0.65 + 0.35 * Math.sin(u * 46 - age * 9);
      const ends = Math.min(1, u * 8, (1 - u) * 8 + 0.4);
      const inten = 0.95 * env * shimmer * ends;
      const o = k * 3;
      gp[o] = ax * w0 + cx * w1 + bx * w2;
      gp[o + 1] = ay * w0 + cy * w1 + by * w2;
      gp[o + 2] = az * w0 + cz * w1 + bz * w2;
      gc[o] = cr * inten;
      gc[o + 1] = cg * inten;
      gc[o + 2] = cb * inten;
      gs[k] = sz * (0.8 + 0.4 * shimmer);
    }
    if (bm.tool > 0) writePulse(uni, bm, k0, sz);
  }
  return k;
}

/** Overlays the tool-call pulse on three of the beam's own thread slots (no extra sprites): a bright bead, tool-coloured. */
function writePulse(uni: UniverseState, bm: Beam, k0: number, sz: number): void {
  const u = pulsePos(bm.age, bm.travel);
  if (u < 0) return;
  const g = pulseGain(bm.age, bm.travel);
  const gs = uni.glowSize;
  const gc = uni.glowCol;
  const c = bm.tool * 3;
  const jc = Math.round(u * (BEAM_PTS - 1));
  for (let d = -1; d <= 1; d++) {
    const j = jc + d;
    if (j < 0 || j >= BEAM_PTS) continue;
    const s = k0 + j;
    if (gs[s] === 0) continue; // not yet drawn by the head
    const w = d === 0 ? 1 : 0.5;
    const inten = 2.2 * g * w;
    gc[s * 3] = TOOL_RGB[c] * inten;
    gc[s * 3 + 1] = TOOL_RGB[c + 1] * inten;
    gc[s * 3 + 2] = TOOL_RGB[c + 2] * inten;
    gs[s] = sz * (d === 0 ? 2.6 : 1.7);
  }
}
