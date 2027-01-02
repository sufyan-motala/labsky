// A rebuild lays the universe out from scratch, with every body back at its starting angle. Bodies that were already
// there keep the angle they had (and the core and hosts their breathing), so the sky does not jump whenever a client or a
// container comes or goes.
import { isMoon } from '../math.ts';
import { TAU } from '../palette.ts';
import { settle } from './orbits.ts';
import type { Body, UniverseState } from './types.ts';

interface Bodies {
  bodies: Body[];
  byId: Map<string, number>;
}

/** Bodies on one shared circle (moons of a shell, the probe belt) lie within this of each other's radius. */
const SAME_CIRCLE = 0.1;

const turn = (a: number): number => ((a % TAU) + TAU) % TAU;

/** The middle of the widest gap between `angles`. */
export function widestGap(angles: number[]): number {
  const a = angles.map(turn).sort((x, y) => x - y);
  let at = 0;
  let width = -1;
  for (let i = 0; i < a.length; i++) {
    const w = i + 1 < a.length ? a[i + 1] - a[i] : a[0] + TAU - a[i];
    if (w > width) {
      width = w;
      at = a[i] + w / 2;
    }
  }
  return turn(at);
}

/** Whether siblings of this body share its circle, evenly spaced by the layout (place.ts). */
function sharesCircle(b: Body, parent: Body): boolean {
  if (parent.kind === 'core') return b.kind === 'probe';
  return isMoon(b.kind, parent.kind);
}

/** What an event's impact, or acting, left on a body and has not faded yet. */
function carryImpact(b: Body, o: Body): void {
  b.flash = o.flash;
  b.flashColor.copy(o.flashColor);
  b.nova = o.nova;
  b.novaColor.copy(o.novaColor);
  b.deploy = o.deploy;
  b.think = o.think;
}

/** Continue the orbits, the breathing and the impacts of `old` in the freshly built `uni`. */
export function carryOrbits(uni: Bodies, old: Bodies): void {
  const circles = new Map<number, Body[]>(); // the bodies already in place, per parent
  const homeless: Body[] = []; // new on a shared circle: the layout's angle may be taken by a body that kept its own
  for (const b of uni.bodies) {
    // The core is matched by place, not id (see below).
    const o = b === uni.bodies[0] ? old.bodies[0] : old.bodies[old.byId.get(b.id) ?? -1];
    if (o) carryImpact(b, o);
    if (b.parent < 0) {
      if (o) {
        b.breath = o.breath;
        b.gpuBreath = o.gpuBreath;
      }
      continue;
    }
    if (b.fixed) continue; // fixed bodies follow the clock, not `theta`
    const parent = uni.bodies[b.parent];
    const shared = sharesCircle(b, parent);
    // The belt's radius follows the size of the lab; a moon's changes only when it moves to another shell.
    const same =
      o !== undefined &&
      o.parent >= 0 &&
      // The first body is the core, whose id changes when a real one replaces the virtual one.
      (o.parent === 0 ? b.parent === 0 : old.bodies[o.parent].id === parent.id) &&
      (!shared || b.parent === 0 || Math.abs(o.r - b.r) < SAME_CIRCLE);
    if (same) b.theta = b.ang = o.theta;
    if (!shared) continue;
    if (!same) homeless.push(b);
    else {
      const c = circles.get(b.parent);
      if (c) c.push(b);
      else circles.set(b.parent, [b]);
    }
  }
  for (const b of homeless) {
    const c = circles.get(b.parent);
    const near = c?.filter((x) => Math.abs(x.r - b.r) < SAME_CIRCLE);
    if (!c || !near?.length) continue; // nobody there yet: the layout's own spacing holds
    b.theta = b.ang = widestGap(near.map((x) => x.theta));
    c.push(b);
  }
  settle(uni.bodies); // an event drawn before the next frame measures its path between these positions
}

/** Empties the sky of comets, beams and impacts: on a replay's rewind, they belong to the future. */
export function dropFlights(uni: UniverseState): void {
  for (const c of uni.comets) c.on = false;
  for (const b of uni.beams) b.on = false;
  for (const b of uni.bodies) b.flash = b.nova = b.deploy = b.think = 0;
  uni.activity = uni.pulse = 0;
}

/**
 * Comets and beams in the air finish their flight in the freshly built `uni`, between the same two bodies; one whose
 * source or target is gone is dropped. Takes over `old`'s pools, which are the same size in every universe.
 */
export function carryFlights(uni: UniverseState, old: UniverseState): void {
  // The core is matched by place, as for links: its id changes when a real one replaces the virtual one.
  const now = (i: number): number => (i === 0 ? 0 : (uni.byId.get(old.bodies[i].id) ?? -1));
  for (const pool of [old.comets, old.beams]) {
    for (const f of pool) {
      const from = f.on ? now(f.from) : -1;
      const to = f.on ? now(f.to) : -1;
      f.on = from >= 0 && to >= 0;
      // A free slot must still index a body: writeComets reads its ends too.
      f.from = f.on ? from : 0;
      f.to = f.on ? to : 0;
    }
  }
  uni.comets = old.comets;
  uni.beams = old.beams;
}
