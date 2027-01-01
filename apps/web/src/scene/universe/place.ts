// Placement: turns one entity into a Body with its orbit (parent, radius, speed, tilt). Layout is deterministic:
// everything random is seeded from the entity id, so a reload puts every body back where it was (a rebuild keeps the orbits: carry.ts).
import { Euler, Quaternion, Vector3 } from 'three';
import { Color } from 'three';
import type { Entity } from '@labsky/model';
import type { Body, UniverseState } from './types.ts';
import { GOLDEN, MESH_MOON, MESH_NONE, MESH_PLANET, TAU } from '../palette.ts';
import { gauss, hash, rng } from '../util.ts';
import { KNOWN, group } from '../math.ts';
import { wholeTurns } from '../materials.ts';
import { hostOf } from './focus.ts';

/** Orbit parameters being decided for one body. */
interface Orbit {
  rad: number;
  omega: number;
  theta: number;
  lift: number;
  orbitParent: number;
  ax: Vector3;
  bx: Vector3;
}

/** Tilts the orbit plane of `o` away from its parent's plane by up to `amt` radians. */
function tilt(o: Orbit, p: Body, r: () => number, amt: number, rr: () => number = r): void {
  const qq = new Quaternion().setFromEuler(new Euler((rr() - 0.5) * amt, rr() * TAU, (rr() - 0.5) * amt));
  o.ax = p.ax.clone().applyQuaternion(qq);
  o.bx = p.bx.clone().applyQuaternion(qq);
}

export function addBody(
  uni: UniverseState,
  e: Entity,
  parent: number,
  r: number,
  theta: number,
  omega: number,
  ax: Vector3,
  bx: Vector3,
  size: number,
  mesh: number,
): number {
  const idx = uni.bodies.length;
  uni.bodies.push({
    id: e.id,
    kind: e.kind,
    e,
    parent,
    r,
    theta,
    omega,
    lift: 0,
    ax,
    bx,
    nx: new Vector3().crossVectors(bx, ax).normalize(),
    size,
    targetSize: size,
    color: new Color(),
    glow: 1,
    pos: new Vector3(),
    mesh,
    inst: -1,
    galaxy: -1,
    flash: 0,
    flashColor: new Color(),
    nova: 0,
    novaColor: new Color(),
    deploy: 0,
    phase: 0,
    breath: 0,
    gpuBreath: 0,
    busy: 0,
    fixed: false,
    tint: 0,
    think: 0,
    ember: 0,
    lift0: 0,
    ang: theta,
    streams: 0,
    dl: 0,
    qps: 0,
    blocked: 0,
    sparkAcc: 0,
    meteorAcc: 0,
  });
  uni.byId.set(e.id, idx);
  return idx;
}

/** Children of a host: the galaxy's disks, its rim-patrolling agent, or planets spread over the disc. */
function orbitInHost(
  uni: UniverseState,
  o: Orbit,
  p: Body,
  kind: string,
  rk: number,
  nk: number,
  r: () => number,
): void {
  const g = uni.galaxies[p.galaxy];
  const gr = g.radius;
  if (kind === 'disk') {
    o.rad = gr * 1.12;
    o.omega = wholeTurns(g.spin * 0.7); // on the shader clock, like its belt
  } else if (kind === 'agent') {
    // The agent circles the galaxy's rim, clear of the bright bulge, so it reads on its own.
    o.rad = gr * 0.98;
    o.omega = 0.035;
  } else {
    // Spread children evenly in radius so planets don't collide; jitter keeps it organic. Phases follow
    // the golden angle by rank, so neighbours in radius never bunch up on one side of the disc.
    o.rad = gr * (0.26 + 0.64 * ((rk + 0.3 + r() * 0.4) / nk));
    o.omega = (0.05 / Math.sqrt(o.rad / gr)) * (0.8 + r() * 0.4);
    o.theta = rk * GOLDEN * 3 + r() * 0.3;
  }
}

/** Children of the core: devices, the client swarm, agents, the probe belt, or orphans. */
function orbitInCore(
  _uni: UniverseState,
  o: Orbit,
  p: Body,
  kind: string,
  rk: number,
  nk: number,
  r: () => number,
  R: number,
): void {
  o.ax = new Vector3(1, 0, 0);
  o.bx = new Vector3(0, 0, 1);
  if (kind === 'device') {
    o.rad = 7 + 1.6 * rk;
    o.omega = 0.05 + r() * 0.02;
    tilt(o, p, r, 0.25);
    o.theta = rk * GOLDEN * 2 + r() * 0.3;
  } else if (kind === 'client') {
    // A compact swarm hugging the sun: many clients add shimmer, not clutter.
    o.rad = 2.0 + r() * 1.4;
    o.omega = 0.15 + r() * 0.25;
    tilt(o, p, r, 2.4);
  } else if (kind === 'agent') {
    o.rad = Math.max(14, R * 0.42);
    o.omega = 0.03;
    tilt(o, p, r, 0.7);
  } else if (kind === 'probe') {
    // Probes: an evenly spaced beacon belt in the core plane (calm structure, however many there are).
    o.rad = Math.max(11, R * 0.52);
    o.omega = 0.012;
    o.theta = (rk / nk) * TAU + r() * 0.05;
    o.lift = gauss(r) * 0.12;
  } else {
    o.rad = R * (0.25 + 0.2 * ((rk + r()) / nk));
    o.omega = 0.03 + r() * 0.02;
    tilt(o, p, r, 0.4);
  }
}

/** Moons of devices / planets, clients, and workload-attached agents. */
function orbitElsewhere(
  uni: UniverseState,
  o: Orbit,
  e: Entity,
  p: Body,
  pi: number,
  kind: string,
  rk: number,
  nk: number,
  r: () => number,
): void {
  const pk = p.kind;
  if (pk === 'device') {
    o.rad = 0.7 + r() * 0.9;
    o.omega = (0.25 + r() * 0.5) * (r() < 0.15 ? -1 : 1);
    tilt(o, p, r, 3);
  } else if (kind === 'agent') {
    // An agent attached to a workload keeps clear space: it patrols the rim of its galaxy, lifted above the
    // disc, with a flowing tether back to the workload it runs in. Hugging the workload put body, rings
    // and label on top of the bright bulge and the parent's moons.
    const h = hostOf(uni.bodies, pi);
    uni.tethers.push(e.id, p.id);
    if (h >= 0) {
      const hb = uni.bodies[h];
      const gr = uni.galaxies[hb.galaxy].radius;
      o.ax = hb.ax;
      o.bx = hb.bx;
      o.rad = gr * 1.2;
      o.omega = 0.03;
      o.orbitParent = h;
      o.lift = gr * 0.2;
    } else {
      o.rad = Math.max(3.2, p.size * 5);
      o.omega = 0.07;
      o.lift = 1.6;
    }
  } else if (kind === 'client') {
    o.rad = p.size * 1.6 + 0.3 + r() * 0.6;
    o.omega = 0.4 + r() * 0.3;
    tilt(o, p, r, 3);
  } else {
    // Moons of a planet-like parent: shells of evenly spaced moons (5, 8, 11, ...), each shell in its own
    // plane, so a stack with a dozen containers stays a tidy system instead of a long spray of rings.
    let shell = 0;
    let first = 0;
    let per = 5;
    while (rk >= first + per) {
      first += per;
      shell++;
      per = 5 + 3 * shell;
    }
    const inShell = Math.max(1, Math.min(per, nk - first));
    const shellRad = p.size * 1.8 + 0.35 + shell * 0.5;
    o.rad = shellRad + r() * 0.06;
    // One speed per shell, from the shell's radius rather than the moon's jittered one, or neighbours drift together.
    o.omega = (0.42 / Math.sqrt(shellRad)) * (1 - shell * 0.12);
    o.theta = ((rk - first) / inShell) * TAU + shell * 0.9;
    tilt(o, p, r, 0.8, rng(hash(p.id) ^ ((shell + 1) * 7919)));
  }
}

export function placeChild(
  uni: UniverseState,
  e: Entity,
  pi: number,
  rank: Map<string, number>,
  count: Map<string, number>,
  R: number,
): void {
  const p = uni.bodies[pi];
  const r = rng(hash(e.id));
  const rk = rank.get(e.id) || 0;
  const nk = count.get(p.id + '|' + group(e.kind, p.kind)) || 1;
  const o: Orbit = { rad: 0, omega: 0, theta: r() * TAU, lift: 0, orbitParent: pi, ax: p.ax, bx: p.bx };
  let mesh: number = MESH_NONE;
  let size = 0.3;
  const pk = p.kind;
  const kind = e.kind;
  const planetLike = kind === 'stack' || kind === 'agent' || !KNOWN.has(kind);
  if (kind === 'stack') size = 0.5;
  else if (kind === 'service') size = 0.17;
  else if (kind === 'device') size = 0.32;
  else if (kind === 'agent') size = 0.5;
  else if (kind === 'client') size = 0.07;
  else if (kind === 'disk') size = 0.12;
  else if (kind === 'probe') size = 0.1;
  else size = 0.32;
  if (planetLike) mesh = MESH_PLANET;
  else if (kind === 'service' || kind === 'device') mesh = MESH_MOON;

  if (pk === 'host') orbitInHost(uni, o, p, kind, rk, nk, r);
  else if (pk === 'core') orbitInCore(uni, o, p, kind, rk, nk, r, R);
  else orbitElsewhere(uni, o, e, p, pi, kind, rk, nk, r);
  const idx = addBody(uni, e, o.orbitParent, o.rad, o.theta, o.omega, o.ax, o.bx, size, mesh);
  const b = uni.bodies[idx];
  b.phase = r() * TAU;
  b.lift = o.lift;
  if (kind === 'disk' && pk === 'host') {
    b.fixed = true;
    b.theta = (rk / nk) * TAU + r() * 0.4;
  }
  if (pk === 'host' && kind !== 'disk') b.lift = gauss(r) * 0.25;
  if (kind === 'agent') {
    // The agent hovers above its host's disc, like an overseer, so its halo never sinks into the dust.
    uni.agents.push(idx);
    if (pk === 'host') b.lift = uni.galaxies[p.galaxy].radius * 0.16;
    else if (pk === 'core') b.lift = 1.2;
  }
  b.lift0 = b.lift;
}
