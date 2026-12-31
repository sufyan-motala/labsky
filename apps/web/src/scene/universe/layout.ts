// Layout: decides the host ring, places the core, hosts and every other entity, then builds the visuals.
import { Euler, Quaternion, Vector3 } from 'three';
import type { BufferAttribute, Points } from 'three';
import type { ShaderMaterial } from 'three';
import type { Entity } from '@labsky/model';
import type { Store } from '../../state.ts';
import type { Quality, UniverseState } from './types.ts';
import { MESH_NONE, TAU } from '../palette.ts';
import { GALAXY, clamp, gauss, hash, rng } from '../util.ts';
import { group } from '../math.ts';
import { wholeTurns } from '../materials.ts';
import { MAX_DEPTH } from './tuning.ts';
import { addBody, placeChild } from './place.ts';
import { buildMeshes } from './meshes.ts';
import { buildCoreDust, buildGuides } from './guides.ts';
import { buildGalaxies } from './galaxies.ts';
import { buildEdges } from './links-build.ts';
import { buildGlow } from './glow-build.ts';
import { refreshUniverse } from './refresh.ts';

/** What the layout decided before any body exists. */
interface Plan {
  ents: Entity[];
  hosts: Entity[];
  core: Entity;
  gR: number[]; // galaxy radius per host
  n: number; // host count
  R: number; // host ring radius
}

function descend(store: Store, e: Entity, kind: string): Entity | undefined {
  let p = e.parent ? store.entities.get(e.parent) : undefined;
  for (let i = 0; p && i < MAX_DEPTH; i++) {
    if (p.kind === kind) return p;
    p = p.parent ? store.entities.get(p.parent) : undefined;
  }
  return undefined;
}

/** Entities in id order, galaxy sizes, host ring radius (sets `extent` / `ringR`), and the (possibly virtual) core. */
function planLayout(uni: UniverseState): Plan {
  const store = uni.store;
  const ents = [...store.entities.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const hosts = ents.filter((e) => e.kind === 'host');
  const coreE = ents.find((e) => e.kind === 'core');

  // Descendant count per host drives galaxy size and dust.
  const desc = new Map<string, number>();
  for (const e of ents) {
    const h = descend(store, e, 'host');
    if (h) desc.set(h.id, (desc.get(h.id) || 0) + 1);
  }
  const gR = hosts.map((h) => clamp(8 + 1.5 * Math.sqrt(desc.get(h.id) || 0), 8, 19));
  const n = hosts.length;
  const maxG = Math.max(8, ...gR);
  let R = maxG + 17;
  if (n > 1) {
    const s = Math.sin(Math.PI / n);
    for (let i = 0; i < n; i++) R = Math.max(R, (gR[i] + gR[(i + 1) % n] + 7) / (2 * s));
  }
  uni.extent = R + maxG + 4;
  uni.ringR = n > 1 ? R : 0;
  const core: Entity = coreE || { id: '', kind: 'core', label: 'core', status: 'ok', source: '' };
  return { ents, hosts, core, gR, n, R };
}

/** Hosts: a ring around the core, angle jittered by id; galaxy disc tilt seeded too. */
function placeHosts(uni: UniverseState, plan: Plan): void {
  const { hosts, gR, R, n } = plan;
  const used = new Set<number>();
  const rot0 = n ? ((hash(hosts[0].id) % 1000) / 1000) * TAU : 0;
  hosts.forEach((h, i) => {
    const r = rng(hash(h.id));
    const ang = rot0 + (i / Math.max(1, n)) * TAU + (r() - 0.5) * (n > 1 ? 0.5 / n : 0) * TAU;
    const rad = n === 0 ? 0 : R * (0.94 + r() * 0.1);
    const pos = new Vector3(Math.cos(ang) * rad, gauss(r) * R * 0.05, Math.sin(ang) * rad);
    const quat = new Quaternion().setFromEuler(new Euler((r() - 0.5) * 0.6, r() * TAU, (r() - 0.5) * 0.5, 'YXZ'));
    const ax = new Vector3(1, 0, 0).applyQuaternion(quat);
    const bx = new Vector3(0, 0, 1).applyQuaternion(quat);
    const idx = addBody(uni, h, -1, 0, 0, 0, ax, bx, gR[i] * 0.1, MESH_NONE);
    const b = uni.bodies[idx];
    b.pos.copy(pos);
    b.r = 0;
    b.galaxy = uni.galaxies.length;
    let tint = hash(h.id) % GALAXY.length;
    while (used.has(tint) && used.size < GALAXY.length) tint = (tint + 1) % GALAXY.length;
    used.add(tint);
    uni.galaxies.push({
      body: idx,
      radius: gR[i],
      spin: wholeTurns(0.016 + r() * 0.01),
      points: null as unknown as Points,
      mat: null as unknown as ShaderMaterial,
      colors: null as unknown as BufferAttribute,
      belt: [],
    });
    b.tint = tint;
    b.phase = r() * TAU;
  });
}

/** Everything else, parents before children. Orphans orbit the core. */
function placeRest(uni: UniverseState, plan: Plan): void {
  const { ents, hosts, core, R } = plan;
  const store = uni.store;
  const placed = new Set<string>([core.id, ...hosts.map((h) => h.id)]);
  let rest = ents.filter((e) => !placed.has(e.id) && e.kind !== 'core');
  const childRank = new Map<string, number>();
  const childCount = new Map<string, number>();
  for (const e of rest) {
    const p = (e.parent && e.parent !== e.id && store.entities.get(e.parent)) || core;
    const k = p.id + '|' + group(e.kind, p.kind);
    childRank.set(e.id, childCount.get(k) || 0);
    childCount.set(k, (childCount.get(k) || 0) + 1);
  }
  for (let pass = 0; rest.length && pass < 10; pass++) {
    const next: Entity[] = [];
    for (const e of rest) {
      const pid = e.parent && store.entities.has(e.parent) && e.parent !== e.id ? e.parent : core.id;
      const pi = uni.byId.get(pid);
      if (pi === undefined) {
        if (pass < 9) next.push(e);
        else placeChild(uni, e, 0, childRank, childCount, R);
        continue;
      }
      placeChild(uni, e, pi, childRank, childCount, R);
    }
    rest = next;
  }
}

/** Core-system radius and the weighted centre (keeps a lopsided lab, e.g. one host, framed nicely). */
function settleBounds(uni: UniverseState, n: number): void {
  uni.coreR = 5;
  for (const b of uni.bodies) if (b.parent === 0 && b.kind !== 'client') uni.coreR = Math.max(uni.coreR, b.r + 1);

  // Weighted centre: keeps a lopsided lab (one host) framed nicely.
  uni.center.set(0, 0, 0);
  if (n) {
    for (const g of uni.galaxies) uni.center.add(uni.bodies[g.body].pos);
    uni.center.multiplyScalar(1 / (n + 1));
    uni.extent = Math.max(uni.extent * (n === 1 ? 0.62 : 1), 24);
  }
}

/** Builds bodies, orbits and all geometry from the store. Called once per topology change. */
export function buildUniverse(uni: UniverseState, q: Quality): void {
  const plan = planLayout(uni);
  // Core (virtual when the lab has no gateway entity: the sun is the visual anchor).
  addBody(uni, plan.core, -1, 0, 0, 0, new Vector3(1, 0, 0), new Vector3(0, 0, 1), 2, MESH_NONE);
  placeHosts(uni, plan);
  placeRest(uni, plan);
  settleBounds(uni, plan.n);
  buildMeshes(uni);
  buildGuides(uni, plan.R);
  buildGalaxies(uni, q);
  buildCoreDust(uni, q, plan.R);
  buildEdges(uni);
  buildGlow(uni);
  refreshUniverse(uni);
}
