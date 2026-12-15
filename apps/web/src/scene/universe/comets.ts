// Comets: ambient traffic hops and event flights (agent actions, supernovas, deploys) from body to body.
import { Vector3 } from 'three';
import type { Color } from 'three';
import type { Body, Comet, UniverseState } from './types.ts';
import { AMBIENT, COMETS, NOVA_HOT, TAIL } from '../palette.ts';
import { clamp } from '../util.ts';
import { bez, easeInOut } from '../math.ts';
import { setGlow } from './glow.ts';

const tmpA = new Vector3();
const tmpD = new Vector3();

/** A free comet; failing that (for events) the oldest ambient one, because events beat ambient traffic. */
export function pickComet(comets: Comet[], event: boolean): Comet | undefined {
  let c: Comet | undefined;
  for (const x of comets) if (!x.on) { c = x; break; }
  if (!c && event) {
    for (const x of comets) if (!x.event && (!c || x.t > c.t)) c = x;
  }
  return c;
}

export function launch(uni: UniverseState, from: number, to: number, col: Color, event: boolean): Comet | undefined {
  const c = pickComet(uni.comets, event);
  if (!c) return undefined;
  const a = uni.bodies[from].pos;
  const b = uni.bodies[to].pos;
  const d = a.distanceTo(b);
  c.on = true;
  c.from = from;
  c.to = to;
  c.t = 0;
  c.event = event;
  c.fx = undefined;
  c.dur = event ? clamp(0.9 + d * 0.035, 1.1, 2.6) : clamp(0.6 + d * 0.05, 0.6, 2.2);
  c.color.copy(col);
  c.size = event ? Math.max(0.55, 16 * uni.wpp) : 0.2;
  c.tail = event ? TAIL : 7;
  const r = Math.random;
  c.lift.set(r() - 0.5, 0.8 + r() * 0.6, r() - 0.5).normalize().multiplyScalar(d * (event ? 0.36 : 0.18));
  return c;
}

/** Advances a flying comet; true when it just landed AND it is an event (the caller applies the impact). */
export function stepComet(c: Comet, dt: number): boolean {
  c.t += dt / c.dur;
  if (c.t >= 1) {
    c.on = false;
    return c.event;
  }
  return false;
}

/** Impact of an event comet: flash the target; a supernova / deploy adds its own flourish. */
export function arrive(tb: Body, c: Comet): void {
  tb.flash = 1;
  tb.flashColor.copy(c.color);
  if (c.fx === 'nova') {
    tb.nova = 1;
    tb.novaColor.copy(c.color);
    tb.flashColor.copy(NOVA_HOT);
  } else if (c.fx === 'deploy') tb.deploy = 1;
}

/** Ambient traffic: small packets hopping between bodies so a quiet lab still feels alive. */
export function spawnAmbient(uni: UniverseState, t: number): void {
  const B = uni.bodies;
  if (t > uni.nextAmbient && B.length > 1) {
    const rate = clamp(1.2 + B.length * 0.03, 1.2, 5);
    uni.nextAmbient = t + (0.4 + Math.random()) / rate;
    const i = 1 + Math.floor(Math.random() * (B.length - 1));
    const b = B[i];
    if (b.parent >= 0 && b.e.status !== 'down') {
      const out = Math.random() < 0.5;
      launch(uni, out ? b.parent : i, out ? i : b.parent, b.kind === 'client' ? AMBIENT : b.color, false);
    }
  }
}

/** Comet tails, TAIL slots per comet from `k`; returns the next free slot. */
export function writeComets(uni: UniverseState, dt: number, k: number): number {
  const B = uni.bodies;
  const gs = uni.glowSize;
  for (let ci = 0; ci < COMETS; ci++) {
    const c = uni.comets[ci];
    if (c.on && stepComet(c, dt)) arrive(B[c.to], c);
    const a = B[c.from].pos;
    const b = B[c.to].pos;
    tmpD.addVectors(a, b).multiplyScalar(0.5).add(c.lift);
    for (let j = 0; j < TAIL; j++, k++) {
      if (!c.on || j >= c.tail) {
        gs[k] = 0;
        continue;
      }
      const u = c.t - j * (c.event ? 0.018 : 0.03);
      if (u < 0) {
        gs[k] = 0;
        continue;
      }
      const e = easeInOut(u);
      bez(a, tmpD, b, e, tmpA);
      const fall = 1 - j / c.tail;
      const inten = (c.event ? 1.3 : 0.5) * fall * fall;
      setGlow(uni, k, tmpA.x, tmpA.y, tmpA.z, c.color.r, c.color.g, c.color.b, c.size * (0.5 + 0.5 * fall), inten);
    }
  }
  return k;
}
