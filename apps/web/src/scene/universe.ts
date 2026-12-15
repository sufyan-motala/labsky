// Builds the cosmic layout from the entity graph (see the mapping table in AGENTS.md) and animates it.
// Geometry is (re)built only when the topology changes; per frame we only write into preallocated
// typed arrays (instance matrices, glow sprites, edge packets, comets), so steady state allocates nothing.
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Euler,
  Group,
  IcosahedronGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Points,
  Quaternion,
  RingGeometry,
  SphereGeometry,
  Vector3,
} from 'three';
import type { ShaderMaterial } from 'three';
import type { Entity, Fx, Kind, LabEvent } from '@labsky/model';
import type { Store } from '../state.ts';
import { BELT_CAP, GAIN_REF, gainFor } from '../quality.ts';
import {
  bodyMaterial,
  edgeMaterial,
  glowMaterial,
  haloMaterial,
  orbitDustMaterial,
  rippleMaterial,
  sunMaterial,
} from './materials.ts';
import { GALAXY, STATUS, bodyColor, clamp, gauss, hash, rng } from './util.ts';
import {
  AGENT_C, AMBIENT, BEAMS, BEAM_PTS, COMETS, COOL, CORONA, DEPLOY_C, DEPLOY_S, DL_C, GOLDEN, GPU_C, HOT, LINK_C,
  MAX_RIPPLES, MAX_SPARKS, MAX_TRAILS, MESH_MOON, MESH_NONE, MESH_PLANET, NEUTRAL, NOVA_HOT, NOVA_S, ORANGE, ORBIT_C,
  PINK, PROBE_C, SPARK_C, SPARK_LIFE, SUN_R, TAIL, TAU, TETHER_C, WARM, WHITE,
} from './palette.ts';
import { KNOWN, bez, ctrl, easeInOut, group, logSize } from './math.ts';

import type { Beam, Body, Comet, EdgeRec, Galaxy, Pkt, Quality, UniverseState } from './universe/types.ts';
import { hostOf, isUnder } from './universe/focus.ts';
import { stepBodies } from './universe/orbits.ts';
import { updateGalaxyUniforms, writeInstances } from './universe/instances.ts';
import { flushGlow, writeBodyGlow, writeGateway, writeSunAndGpuGlow } from './universe/glow.ts';
import { updateTrails } from './universe/trails.ts';
import { updateLinks, writePackets } from './universe/links.ts';
import { beam } from './universe/beams.ts';
import { launch, spawnAmbient, writeComets } from './universe/comets.ts';
import { writeBeams } from './universe/beams.ts';
import { writeDownloads } from './universe/downloads.ts';
import { emitSparks, writeSparks } from './universe/sparks.ts';
import { updateRipples } from './universe/ripples.ts';
import { refreshUniverse } from './universe/refresh.ts';

export type { Body, Quality };

const tmpA = new Vector3();
const tmpC = new Vector3();
const tmpD = new Vector3();
const tmpCol = new Color();
const UP = new Vector3(0, 1, 0);

function descend(store: Store, e: Entity, kind: string): Entity | undefined {
  let p = e.parent ? store.entities.get(e.parent) : undefined;
  for (let i = 0; p && i < 8; i++) {
    if (p.kind === kind) return p;
    p = p.parent ? store.entities.get(p.parent) : undefined;
  }
  return undefined;
}

export class Universe implements UniverseState {
  group = new Group();
  bodies: Body[] = [];
  byId = new Map<string, number>();
  galaxies: Galaxy[] = [];
  extent = 40;
  /** Radius of the host ring (0 when there is at most one host). */
  ringR = 0;
  /** Radius of the core's own system (devices, probe belt, orphans), for framing. */
  coreR = 9;
  center = new Vector3();
  planets!: InstancedMesh;
  moons!: InstancedMesh;
  glowGeo = new BufferGeometry();
  glowPos!: Float32Array;
  glowCol!: Float32Array;
  glowSize!: Float32Array;
  lineGeo = new BufferGeometry();
  linePos!: Float32Array;
  edges: EdgeRec[] = [];
  pkts: Pkt[] = [];
  comets: Comet[] = [];
  nextAmbient = 0;
  spotlit = -1;
  disposables: { dispose(): void }[] = [];
  store: Store;
  sun!: Mesh;
  corona!: Mesh;
  trailIdx: number[] = [];
  /** Agent -> workload tethers, as id pairs (drawn as flowing links). */
  tethers: string[] = [];
  edgeMat!: ShaderMaterial;
  trailGeo = new BufferGeometry();
  trailPos!: Float32Array;
  trailCol!: Float32Array;
  dustMats: ShaderMaterial[] = [];
  dustGeos: BufferGeometry[] = [];
  /** Agent body indices (kind agent). */
  agents: number[] = [];
  /** The internet gateway: a distant point the scene keeps in a fixed screen spot; WAN + downloads pour out of it. */
  gateway = new Vector3(0, 80, 0);
  /** World size that reads as a fixed on-screen size at the gateway's distance. */
  gwSize = 6;
  /** World units per CSS pixel at the camera's focus distance (set by the scene every frame). */
  wpp = 0.1;
  beams: Beam[] = [];
  ripGeo = new BufferGeometry();
  ripPos = new Float32Array(MAX_RIPPLES * 3);
  ripCol = new Float32Array(MAX_RIPPLES * 3);
  ripSize = new Float32Array(MAX_RIPPLES);
  ripW = new Float32Array(MAX_RIPPLES);
  // Metric-driven emitters (rebuilt on refresh, read every frame).
  streamers: number[] = [];
  sparkers: number[] = [];
  probes: number[] = [];
  q: Quality;
  dlBody: Int16Array;
  dlPhase: Float32Array;
  dlSpeed: Float32Array;
  dlOff: Float32Array;
  spBody = new Int16Array(MAX_SPARKS).fill(-1);
  spAge = new Float32Array(MAX_SPARKS);
  spDir = new Float32Array(MAX_SPARKS * 3);
  spRed = new Uint8Array(MAX_SPARKS);
  spCur = 0;
  dlList: number[] = [];
  /** Bodies currently in crit (refreshed on data changes, read every frame by the autopilot). */
  crits: number[] = [];
  nRip = 0;
  focus = 0;
  spotHost = -1;


  constructor(store: Store, q: Quality) {
    this.store = store;
    this.q = q;
    this.dlBody = new Int16Array(q.downloads).fill(-1);
    this.dlPhase = new Float32Array(q.downloads);
    this.dlSpeed = new Float32Array(q.downloads);
    this.dlOff = new Float32Array(q.downloads * 3);
    this.build(q);
  }

  // ---------------------------------------------------------------- build

  private build(q: Quality): void {
    const store = this.store;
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
    this.extent = R + maxG + 4;
    this.ringR = n > 1 ? R : 0;

    // Core (virtual when the lab has no gateway entity: the sun is the visual anchor).
    const core: Entity = coreE || { id: '', kind: 'core', label: 'core', status: 'ok', source: '' };
    this.addBody(core, -1, 0, 0, 0, new Vector3(1, 0, 0), new Vector3(0, 0, 1), 2, MESH_NONE);

    // Hosts: a ring around the core, angle jittered by id; galaxy disc tilt seeded too.
    const used = new Set<number>();
    const rot0 = n ? (hash(hosts[0].id) % 1000) / 1000 * TAU : 0;
    hosts.forEach((h, i) => {
      const r = rng(hash(h.id));
      const ang = rot0 + (i / Math.max(1, n)) * TAU + (r() - 0.5) * (n > 1 ? 0.5 / n : 0) * TAU;
      const rad = n === 0 ? 0 : R * (0.94 + r() * 0.1);
      const pos = new Vector3(Math.cos(ang) * rad, gauss(r) * R * 0.05, Math.sin(ang) * rad);
      const quat = new Quaternion().setFromEuler(
        new Euler((r() - 0.5) * 0.6, r() * TAU, (r() - 0.5) * 0.5, 'YXZ'),
      );
      const ax = new Vector3(1, 0, 0).applyQuaternion(quat);
      const bx = new Vector3(0, 0, 1).applyQuaternion(quat);
      const idx = this.addBody(h, -1, 0, 0, 0, ax, bx, gR[i] * 0.1, MESH_NONE);
      const b = this.bodies[idx];
      b.pos.copy(pos);
      b.r = 0;
      b.galaxy = this.galaxies.length;
      let tint = hash(h.id) % GALAXY.length;
      while (used.has(tint) && used.size < GALAXY.length) tint = (tint + 1) % GALAXY.length;
      used.add(tint);
      this.galaxies.push({
        body: idx,
        radius: gR[i],
        spin: 0.016 + r() * 0.01,
        points: null as unknown as Points,
        mat: null as unknown as ShaderMaterial,
        colors: null as unknown as BufferAttribute,
        belt: [],
      });
      b.tint = tint;
      b.phase = r() * TAU;
    });

    // Everything else, parents before children. Orphans orbit the core.
    const placed = new Set<string>([core.id, ...hosts.map((h) => h.id)]);
    let rest = ents.filter((e) => !placed.has(e.id) && e.kind !== 'core');
    const childRank = new Map<string, number>();
    const childCount = new Map<string, number>();
    for (const e of rest) {
      const p = e.parent && store.entities.has(e.parent) ? e.parent : core.id;
      const k = p + '|' + group(e.kind);
      childRank.set(e.id, childCount.get(k) || 0);
      childCount.set(k, (childCount.get(k) || 0) + 1);
    }
    for (let pass = 0; rest.length && pass < 10; pass++) {
      const next: Entity[] = [];
      for (const e of rest) {
        const pid = e.parent && store.entities.has(e.parent) && e.parent !== e.id ? e.parent : core.id;
        const pi = this.byId.get(pid);
        if (pi === undefined) {
          if (pass < 9) next.push(e);
          else this.placeChild(e, 0, childRank, childCount, R);
          continue;
        }
        this.placeChild(e, pi, childRank, childCount, R);
      }
      rest = next;
    }

    this.coreR = 5;
    for (const b of this.bodies) if (b.parent === 0 && b.kind !== 'client') this.coreR = Math.max(this.coreR, b.r + 1);

    // Weighted centre: keeps a lopsided lab (one host) framed nicely.
    this.center.set(0, 0, 0);
    if (n) {
      for (const g of this.galaxies) this.center.add(this.bodies[g.body].pos);
      this.center.multiplyScalar(1 / (n + 1));
      this.extent = Math.max(this.extent * (n === 1 ? 0.62 : 1), 24);
    }

    this.buildMeshes();
    this.buildGuides(R);
    this.buildGalaxies(q);
    this.buildCoreDust(q, R);
    this.buildEdges();
    this.buildGlow();
    this.refresh();
  }

  private addBody(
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
    const idx = this.bodies.length;
    this.bodies.push({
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
      busy: 0,
      fixed: false,
      tint: 0,
      think: 0,
      lift0: 0,
      ang: theta,
      streams: 0,
      dl: 0,
      qps: 0,
      blocked: 0,
      sparkAcc: 0,
    });
    this.byId.set(e.id, idx);
    return idx;
  }

  private placeChild(
    e: Entity,
    pi: number,
    rank: Map<string, number>,
    count: Map<string, number>,
    R: number,
  ): void {
    const p = this.bodies[pi];
    const r = rng(hash(e.id));
    const rk = rank.get(e.id) || 0;
    const nk = count.get(p.id + '|' + group(e.kind)) || 1;
    let theta = r() * TAU;
    let lift = 0;
    let orbitParent = pi;
    let ax = p.ax;
    let bx = p.bx;
    let rad: number;
    let omega: number;
    let mesh: number = MESH_NONE;
    let size = 0.3;
    const pk = p.kind;
    const tilt = (amt: number, rr = r) => {
      const qq = new Quaternion().setFromEuler(new Euler((rr() - 0.5) * amt, rr() * TAU, (rr() - 0.5) * amt));
      ax = p.ax.clone().applyQuaternion(qq);
      bx = p.bx.clone().applyQuaternion(qq);
    };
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

    if (pk === 'host') {
      const g = this.galaxies[p.galaxy];
      const gr = g.radius;
      if (kind === 'disk') {
        rad = gr * 1.12;
        omega = g.spin * 0.7;
      } else if (kind === 'agent') {
        // The agent circles the galaxy's rim, clear of the bright bulge, so it reads on its own.
        rad = gr * 0.98;
        omega = 0.035;
      } else {
        // Spread children evenly in radius so planets don't collide; jitter keeps it organic. Phases follow
        // the golden angle by rank, so neighbours in radius never bunch up on one side of the disc.
        rad = gr * (0.26 + 0.64 * ((rk + 0.3 + r() * 0.4) / nk));
        omega = (0.05 / Math.sqrt(rad / gr)) * (0.8 + r() * 0.4);
        theta = rk * GOLDEN * 3 + r() * 0.3;
      }
    } else if (pk === 'core') {
      ax = new Vector3(1, 0, 0);
      bx = new Vector3(0, 0, 1);
      if (kind === 'device') {
        rad = 7 + 1.6 * rk;
        omega = 0.05 + r() * 0.02;
        tilt(0.25);
        theta = rk * GOLDEN * 2 + r() * 0.3;
      } else if (kind === 'client') {
        // A compact swarm hugging the sun: many clients add shimmer, not clutter.
        rad = 2.0 + r() * 1.4;
        omega = 0.15 + r() * 0.25;
        tilt(2.4);
      } else if (kind === 'agent') {
        rad = Math.max(14, R * 0.42);
        omega = 0.03;
        tilt(0.7);
      } else if (kind === 'probe') {
        // Probes: an evenly spaced beacon belt in the core plane (calm structure, however many there are).
        rad = Math.max(11, R * 0.52);
        omega = 0.012;
        theta = (rk / nk) * TAU + r() * 0.05;
        lift = gauss(r) * 0.12;
      } else {
        rad = R * (0.25 + 0.2 * ((rk + r()) / nk));
        omega = 0.03 + r() * 0.02;
        tilt(0.4);
      }
    } else if (pk === 'device') {
      rad = 0.7 + r() * 0.9;
      omega = (0.25 + r() * 0.5) * (r() < 0.15 ? -1 : 1);
      tilt(3);
    } else if (kind === 'agent') {
      // An agent attached to a workload keeps clear space: it patrols the rim of its galaxy, lifted above the
      // disc, with a flowing tether back to the workload it runs in. Hugging the workload put body, rings
      // and label on top of the bright bulge and the parent's moons.
      const h = this.hostOf(pi);
      this.tethers.push(e.id, p.id);
      if (h >= 0) {
        const hb = this.bodies[h];
        const gr = this.galaxies[hb.galaxy].radius;
        ax = hb.ax;
        bx = hb.bx;
        rad = gr * 1.2;
        omega = 0.03;
        orbitParent = h;
        lift = gr * 0.2;
      } else {
        rad = Math.max(3.2, p.size * 5);
        omega = 0.07;
        lift = 1.6;
      }
    } else if (kind === 'client') {
      rad = p.size * 1.6 + 0.3 + r() * 0.6;
      omega = 0.4 + r() * 0.3;
      tilt(3);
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
      rad = p.size * 1.8 + 0.35 + shell * 0.5 + r() * 0.06;
      omega = (0.42 / Math.sqrt(rad)) * (1 - shell * 0.12);
      theta = ((rk - first) / inShell) * TAU + shell * 0.9;
      tilt(0.8, rng(hash(p.id) ^ ((shell + 1) * 7919)));
    }
    const idx = this.addBody(e, orbitParent, rad, theta, omega, ax, bx, size, mesh);
    const b = this.bodies[idx];
    b.phase = r() * TAU;
    b.lift = lift;
    if (kind === 'disk' && pk === 'host') {
      b.fixed = true;
      b.theta = (rk / nk) * TAU + r() * 0.4;
    }
    if (pk === 'host' && kind !== 'disk') b.lift = gauss(r) * 0.25;
    if (kind === 'agent') {
      // The agent hovers above its host's disc, like an overseer, so its halo never sinks into the dust.
      this.agents.push(idx);
      if (pk === 'host') b.lift = this.galaxies[p.galaxy].radius * 0.16;
      else if (pk === 'core') b.lift = 1.2;
    }
    b.lift0 = b.lift;
  }

  private buildMeshes(): void {
    let np = 0;
    let nm = 0;
    for (const b of this.bodies) {
      if (b.mesh === MESH_PLANET) b.inst = np++;
      else if (b.mesh === MESH_MOON) b.inst = nm++;
    }
    const mat = bodyMaterial();
    const pg = new IcosahedronGeometry(1, 4);
    const mg = new IcosahedronGeometry(1, 3);
    this.planets = new InstancedMesh(pg, mat, Math.max(1, np));
    this.moons = new InstancedMesh(mg, mat, Math.max(1, nm));
    for (const m of [this.planets, this.moons]) {
      m.count = m === this.planets ? np : nm;
      m.instanceMatrix.setUsage(DynamicDrawUsage);
      m.instanceColor = new InstancedBufferAttribute(new Float32Array(m.instanceMatrix.count * 3), 3);
      m.instanceColor.setUsage(DynamicDrawUsage);
      m.geometry.setAttribute('aInfo', new InstancedBufferAttribute(new Float32Array(m.instanceMatrix.count * 4), 4));
      m.frustumCulled = false;
      this.group.add(m);
    }
    for (const b of this.bodies) {
      if (b.mesh === MESH_NONE) continue;
      const a = (b.mesh === MESH_PLANET ? this.planets : this.moons).geometry.getAttribute('aInfo') as BufferAttribute;
      const r = rng(hash(b.id) ^ 0x51ed);
      a.setXYZW(b.inst, r(), 0.4, b.kind === 'agent' ? 1 : 0, (0.06 + r() * 0.12) * (r() < 0.3 ? -1 : 1));
    }
    this.disposables.push(mat, pg, mg, this.planets, this.moons);

    // Sun: a small white-hot core, a corona + slow rays billboard behind it, glow sprites in update().
    const sg = new SphereGeometry(SUN_R, this.q.sun[0], this.q.sun[1]);
    const sm = new MeshBasicMaterial({ color: new Color('#ffe9c8').multiplyScalar(0.82) });
    this.sun = new Mesh(sg, sm);
    this.group.add(this.sun);
    const cg = new PlaneGeometry(1, 1);
    const cm = sunMaterial();
    cm.uniforms.uSize.value = CORONA;
    cm.uniforms.uCore.value = SUN_R / (CORONA / 2);
    this.corona = new Mesh(cg, cm);
    this.corona.frustumCulled = false;
    this.corona.renderOrder = 1;
    this.group.add(this.corona);
    this.disposables.push(sg, sm, cg, cm);

    // Agent halos: a thin inner ring with a travelling highlight and an outer ring of three arcs, counter-rotating.
    if (this.agents.length) {
      const ga = new RingGeometry(1.62, 1.78, this.q.ring, 1);
      const gb = new RingGeometry(2.2, 2.3, this.q.ring, 1);
      this.disposables.push(ga, gb);
      for (const i of this.agents) {
        const r = rng(hash(this.bodies[i].id) ^ 77);
        const ma = haloMaterial(AGENT_C.clone().multiplyScalar(2.2), 0, 1.62, 1.78);
        const mb = haloMaterial(new Color('#d8e6ff').multiplyScalar(1.3), 3, 2.2, 2.3);
        this.disposables.push(ma, mb);
        const a = new Mesh(ga, ma);
        const b = new Mesh(gb, mb);
        a.rotation.set(Math.PI / 2 + (r() - 0.5) * 0.7, 0, (r() - 0.5) * 0.6, 'XYZ');
        b.rotation.set(Math.PI / 2 + (r() - 0.5) * 1.3 + 0.35, 0.3, (r() - 0.5) * 0.8, 'XYZ');
        a.renderOrder = b.renderOrder = 3;
        this.bodies[i].halo = [a, b];
        this.group.add(a, b);
      }
    }
  }

  private buildGalaxies(q: Quality): void {
    const budget = 13000 * q.dust;
    const want = this.galaxies.map((g) => {
      let d = 0;
      for (const x of this.bodies) if (this.isUnder(x, g.body)) d++;
      return Math.min(6500 * q.dust, (2200 + 140 * d) * q.dust);
    });
    const sum = want.reduce((a, b) => a + b, 0) || 1;
    const scale = Math.min(1, budget / sum);
    this.galaxies.forEach((g, gi) => {
      const hb = this.bodies[g.body];
      const r = rng(hash(hb.id) ^ 0x9e3779b9);
      const tint = new Color(GALAXY[hb.tint]);
      const disks = this.bodies
        .map((b, i) => (b.parent === g.body && b.kind === 'disk' ? i : -1))
        .filter((i) => i >= 0);
      const nDisksAll = this.bodies.reduce((n, x) => n + (x.kind === 'disk' ? 1 : 0), 0);
      const perDisk = Math.min(Math.round(160 * q.dust), Math.floor(BELT_CAP / Math.max(1, nDisksAll)));
      const nDust = Math.max(600, Math.round(want[gi] * scale));
      const total = nDust + disks.length * perDisk;
      const pos = new Float32Array(total * 3);
      const misc = new Float32Array(total * 3);
      const col = new Float32Array(total * 3);
      const arms = 2 + (hash(hb.id) % 3);
      const wind = 2.4 + r() * 1.8;
      const R = g.radius;
      for (let i = 0; i < nDust; i++) {
        const u = r();
        let rr: number;
        let th: number;
        let y: number;
        let sz: number;
        let bulge = 0;
        let om = g.spin;
        if (u < 0.12) {
          rr = Math.abs(gauss(r)) * 0.12 * R;
          th = r() * TAU;
          y = gauss(r) * 0.07 * R * (1 - rr / (0.5 * R));
          tmpCol.copy(WARM).lerp(WHITE, r() * 0.4).multiplyScalar(0.12 + r() * 0.2);
          sz = 0.08 + r() * 0.16;
          bulge = 1;
          om = g.spin * 1.8;
        } else if (u < 0.92) {
          const t = Math.pow(r(), 0.85);
          rr = R * (0.08 + 0.92 * t);
          const arm = Math.floor(r() * arms);
          // A tight bright spine inside a wider, dimmer arm: reads as structure, not fog.
          const spine = r() < 0.35;
          th = (arm / arms) * TAU + t * wind + gauss(r) * (spine ? 0.05 + 0.08 * (1 - t) : 0.16 + 0.2 * (1 - t));
          y = gauss(r) * R * 0.02 * (1.3 - t);
          const hii = r() < 0.03;
          tmpCol
            .copy(hii ? PINK : tint)
            .lerp(WHITE, r() * (spine ? 0.55 : 0.25) * (1 - 0.6 * t))
            .multiplyScalar((spine ? 0.55 + r() * 0.5 : 0.18 + r() * 0.35) * (1.2 - 0.55 * t));
          sz = hii ? 0.28 + r() * 0.25 : spine ? 0.07 + r() * 0.13 : 0.1 + r() * 0.2;
          if (!spine && r() < 0.14) {
            // Gas: big, faint sprites along the arm give it a continuous glow behind the stars.
            th = (arm / arms) * TAU + t * wind + gauss(r) * 0.09;
            tmpCol.copy(tint).lerp(PINK, r() * 0.3).multiplyScalar(0.03 + r() * 0.035);
            sz = 0.9 + r() * 1.3;
          }
          if (r() < 0.012) {
            tmpCol.copy(WHITE).multiplyScalar(0.9);
            sz = 0.35;
          }
        } else {
          rr = R * Math.sqrt(r()) * 1.05;
          th = r() * TAU;
          y = gauss(r) * R * 0.04;
          tmpCol.copy(tint).multiplyScalar(0.07 + r() * 0.1);
          sz = 0.1 + r() * 0.16;
        }
        pos[i * 3] = rr;
        pos[i * 3 + 1] = th;
        pos[i * 3 + 2] = y;
        misc[i * 3] = om;
        misc[i * 3 + 1] = sz;
        misc[i * 3 + 2] = bulge;
        col[i * 3] = tmpCol.r;
        col[i * 3 + 1] = tmpCol.g;
        col[i * 3 + 2] = tmpCol.b;
      }
      // Denser galaxies keep the same total light: more, fainter points (smoother, not brighter).
      if (q.dust > 1) {
        const k = gainFor(q.dust);
        for (let i = 0; i < nDust * 3; i++) col[i] *= k;
      }
      // Asteroid belt: one arc segment per disk, recoloured in place when disk status changes.
      let o = nDust;
      g.belt = [];
      for (const di of disks) {
        const db = this.bodies[di];
        const span = (TAU / disks.length) * 0.85;
        g.belt.push({ disk: di, start: o, count: perDisk });
        for (let k = 0; k < perDisk; k++, o++) {
          pos[o * 3] = R * 1.12 + gauss(r) * 0.35;
          pos[o * 3 + 1] = db.theta + (r() - 0.5) * span;
          pos[o * 3 + 2] = gauss(r) * 0.12;
          misc[o * 3] = db.omega;
          misc[o * 3 + 1] = 0.06 + r() * 0.12;
          misc[o * 3 + 2] = 0;
        }
      }
      const geo = new BufferGeometry();
      geo.setAttribute('position', new BufferAttribute(pos, 3));
      geo.setAttribute('aMisc', new BufferAttribute(misc, 3));
      g.colors = new BufferAttribute(col, 3);
      geo.setAttribute('color', g.colors);
      const mat = orbitDustMaterial();
      const pts = new Points(geo, mat);
      pts.frustumCulled = false;
      pts.position.copy(hb.pos);
      // Local XZ plane -> galaxy plane (ax, bx).
      pts.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(hb.ax, hb.nx, hb.bx));
      g.points = pts;
      g.mat = mat;
      this.dustMats.push(mat);
      this.dustGeos.push(geo);
      this.group.add(pts);
      this.disposables.push(geo, mat);
    });
  }

  /**
   * Orbits, one style everywhere: the host ring is a static faint circle; planets, devices and agents draw
   * their own orbit as a trail (faint full circle, brighter just behind the body) in update(). Network links
   * are dashed and flowing (buildEdges), so they never read as orbits.
   */
  private buildGuides(R: number): void {
    const v: number[] = [];
    const c: number[] = [];
    if (this.galaxies.length > 1) {
      const seg = 192;
      for (let i = 0; i < seg; i++) {
        const a0 = (i / seg) * TAU;
        const a1 = ((i + 1) / seg) * TAU;
        v.push(Math.cos(a0) * R, 0, Math.sin(a0) * R, Math.cos(a1) * R, 0, Math.sin(a1) * R);
        for (let k = 0; k < 2; k++) c.push(ORBIT_C.r * 0.075, ORBIT_C.g * 0.075, ORBIT_C.b * 0.075);
      }
    }
    // Trails: planet-like bodies on a host or the core, devices, agents. A host with a crowd of bare
    // services (no stacks) gets none: dozens of rings would be noise.
    const direct = new Map<number, number>();
    for (const b of this.bodies) if (b.parent > 0 && b.kind === 'service') direct.set(b.parent, (direct.get(b.parent) || 0) + 1);
    this.trailIdx = [];
    for (let i = 0; i < this.bodies.length && this.trailIdx.length < MAX_TRAILS; i++) {
      const b = this.bodies[i];
      if (b.parent < 0) continue;
      const pk = this.bodies[b.parent].kind;
      const top = pk === 'host' || pk === 'core';
      if (
        b.kind === 'agent' ||
        b.kind === 'device' ||
        (top && b.mesh === MESH_PLANET) ||
        (b.kind === 'service' && pk === 'host' && (direct.get(b.parent) || 0) <= 12)
      )
        this.trailIdx.push(i);
    }
    const nT = this.trailIdx.length * this.q.trailSegs * 2;
    this.trailPos = new Float32Array(Math.max(1, nT) * 3);
    this.trailCol = new Float32Array(Math.max(1, nT) * 3);
    this.trailGeo.setAttribute('position', new BufferAttribute(this.trailPos, 3).setUsage(DynamicDrawUsage));
    this.trailGeo.setAttribute('color', new BufferAttribute(this.trailCol, 3).setUsage(DynamicDrawUsage));
    this.trailGeo.setDrawRange(0, nT);
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(new Float32Array(v), 3));
    geo.setAttribute('color', new BufferAttribute(new Float32Array(c), 3));
    const mat = new LineBasicMaterial({ vertexColors: true, transparent: true, blending: AdditiveBlending, depthWrite: false });
    const ring = new LineSegments(geo, mat);
    const trails = new LineSegments(this.trailGeo, mat);
    trails.frustumCulled = false;
    this.group.add(ring, trails);
    this.disposables.push(geo, mat, this.trailGeo);
  }


  /** Corona around the sun + a faint inter-galactic disc so even one host fills the frame. */
  private buildCoreDust(q: Quality, R: number): void {
    const r = rng(1337);
    const nC = Math.round(320 * q.dust);
    const nD = Math.round(2400 * q.dust);
    const total = nC + nD;
    const pos = new Float32Array(total * 3);
    const misc = new Float32Array(total * 3);
    const col = new Float32Array(total * 3);
    const disc = new Color('#5b6fd6');
    const disc2 = new Color('#9a5bd6');
    const gain = gainFor(q.dust, GAIN_REF); // the corona sits right on the sun: extra points must not stack into a brighter core
    for (let i = 0; i < total; i++) {
      let rr: number;
      let y: number;
      let om: number;
      let sz: number;
      if (i < nC) {
        rr = 1.1 + Math.pow(r(), 2) * 2.4;
        y = gauss(r) * 0.6 * (1 - (rr - 1.1) / 3);
        om = 0.25 + r() * 0.35;
        tmpCol.copy(WARM).lerp(ORANGE, r()).multiplyScalar(0.08 + r() * 0.14);
        sz = 0.06 + r() * 0.12;
      } else {
        rr = 5 + Math.pow(r(), 0.7) * (R + 14);
        y = gauss(r) * (0.4 + rr * 0.035);
        om = 0.9 / (rr + 8);
        tmpCol
          .copy(r() < 0.5 ? disc : disc2)
          .lerp(WHITE, r() * 0.3)
          .multiplyScalar(0.06 + r() * 0.12);
        sz = 0.12 + r() * 0.25;
      }
      pos[i * 3] = rr;
      pos[i * 3 + 1] = r() * TAU;
      pos[i * 3 + 2] = y;
      misc[i * 3] = om;
      misc[i * 3 + 1] = sz;
      misc[i * 3 + 2] = i < nC ? 1 : 0;
      col[i * 3] = tmpCol.r * gain;
      col[i * 3 + 1] = tmpCol.g * gain;
      col[i * 3 + 2] = tmpCol.b * gain;
    }
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(pos, 3));
    geo.setAttribute('aMisc', new BufferAttribute(misc, 3));
    geo.setAttribute('color', new BufferAttribute(col, 3));
    const mat = orbitDustMaterial();
    const pts = new Points(geo, mat);
    pts.frustumCulled = false;
    pts.rotation.x = 0.04;
    this.dustMats.push(mat);
    this.dustGeos.push(geo);
    this.group.add(pts);
    this.disposables.push(geo, mat);
  }

  private buildEdges(): void {
    const s = this.store;
    this.edges = [];
    // Initial positions (parents first), so link lengths are known before the first frame.
    for (const b of this.bodies) {
      if (b.parent < 0) continue;
      const pp = this.bodies[b.parent].pos;
      const c = Math.cos(b.theta) * b.r;
      const sn = Math.sin(b.theta) * b.r;
      b.pos.copy(pp).addScaledVector(b.ax, c).addScaledVector(b.bx, sn).addScaledVector(b.nx, b.lift);
    }
    // One link per pair: reported edges first, then the implicit core -> host / device uplinks they don't cover.
    const seen = new Set<string>();
    const add = (a: number | undefined, b: number | undefined, rate: number, color: Color) => {
      if (a === undefined || b === undefined || a === b || this.edges.length >= 300) return;
      const k = a < b ? a + '|' + b : b + '|' + a;
      if (seen.has(k)) return;
      seen.add(k);
      this.edges.push({ a, b, rate, color });
    };
    const net = LINK_C;
    const flow = new Color('#b39bff');
    for (const e of s.edges) {
      const a = this.byId.get(e.from);
      const b = this.byId.get(e.to);
      if (a === undefined || b === undefined) continue;
      if (this.bodies[a].kind === 'client' || this.bodies[b].kind === 'client') continue;
      add(a, b, e.rate != null ? e.rate : -1, e.kind === 'flow' ? flow : net);
    }
    for (const g of this.galaxies) add(0, g.body, -1, net);
    for (let i = 0; i < this.bodies.length; i++) if (this.bodies[i].kind === 'device') add(0, i, -1, net);
    for (let i = 0; i + 1 < this.tethers.length; i += 2) add(this.byId.get(this.tethers[i]), this.byId.get(this.tethers[i + 1]), 0, TETHER_C);
    // Packets proportional to (log) rate within a fixed pool.
    this.pkts = [];
    const r = rng(4242);
    for (let i = 0; i < this.edges.length; i++) {
      const ed = this.edges[i];
      const rate = ed.rate < 0 ? this.hostRate(ed.b) : ed.rate;
      const n = Math.round(clamp(3 + 3 * Math.log10(1 + rate / 1000), 3, 16));
      for (let k = 0; k < n && this.pkts.length < this.q.packets; k++) {
        this.pkts.push({ edge: i, phase: r(), speed: 0.12 + r() * 0.12, rev: r() < 0.4 });
      }
    }
    const nv = this.edges.length * this.q.edgeSegs * 2;
    this.linePos = new Float32Array(Math.max(1, nv) * 3);
    this.lineGeo.setAttribute('position', new BufferAttribute(this.linePos, 3).setUsage(DynamicDrawUsage));
    const lc = new Float32Array(Math.max(1, nv) * 3);
    const lu = new Float32Array(Math.max(1, nv));
    const ls = new Float32Array(Math.max(1, nv) * 2);
    for (let i = 0; i < this.edges.length; i++) {
      const ed = this.edges[i];
      const c = ed.color;
      const rate = ed.rate < 0 ? this.hostRate(ed.b) : ed.rate;
      // Dash speed grows with (log) throughput: an idle link crawls, a busy one streams. Dash length is
      // fixed in world units (~1.6), so short and long links share one rhythm.
      const spd = 0.4 + 0.5 * clamp(Math.log10(1 + rate / 1000), 0, 4);
      const dashes = Math.max(3, Math.round(this.bodies[ed.a].pos.distanceTo(this.bodies[ed.b].pos) / 1.6));
      for (let k = 0; k < this.q.edgeSegs * 2; k++) {
        const t = Math.floor((k + 1) / 2) / this.q.edgeSegs;
        const o = i * this.q.edgeSegs * 2 + k;
        // Fade at both ends: links read as light paths leaving and arriving, not wires.
        const f = 0.7 * Math.min(1, t * 6, (1 - t) * 6);
        lc[o * 3] = c.r * f;
        lc[o * 3 + 1] = c.g * f;
        lc[o * 3 + 2] = c.b * f;
        lu[o] = t;
        ls[o * 2] = spd;
        ls[o * 2 + 1] = dashes;
      }
    }
    this.lineGeo.setAttribute('color', new BufferAttribute(lc, 3));
    this.lineGeo.setAttribute('aU', new BufferAttribute(lu, 1));
    this.lineGeo.setAttribute('aSpd', new BufferAttribute(ls, 2));
    const lm = edgeMaterial();
    this.edgeMat = lm;
    const lines = new LineSegments(this.lineGeo, lm);
    lines.frustumCulled = false;
    this.group.add(lines);
    this.disposables.push(this.lineGeo, lm);
  }

  private hostRate(i: number): number {
    const m = this.bodies[i].e.metrics;
    return m ? (m.rx || 0) + (m.tx || 0) : 0;
  }

  private buildGlow(): void {
    const n =
      this.bodies.length + 2 + this.galaxies.length + this.q.packets + COMETS * TAIL + BEAMS * BEAM_PTS + this.q.downloads + MAX_SPARKS + 2;
    this.glowPos = new Float32Array(n * 3);
    this.glowCol = new Float32Array(n * 3);
    this.glowSize = new Float32Array(n);
    const g = this.glowGeo;
    g.setAttribute('position', new BufferAttribute(this.glowPos, 3).setUsage(DynamicDrawUsage));
    g.setAttribute('color', new BufferAttribute(this.glowCol, 3).setUsage(DynamicDrawUsage));
    g.setAttribute('size', new BufferAttribute(this.glowSize, 1).setUsage(DynamicDrawUsage));
    const mat = glowMaterial();
    const pts = new Points(g, mat);
    pts.frustumCulled = false;
    pts.renderOrder = 2;
    this.group.add(pts);
    this.disposables.push(g, mat);
    for (let i = 0; i < COMETS; i++)
      this.comets.push({
        on: false,
        from: 0,
        to: 0,
        t: 0,
        dur: 1,
        color: new Color(),
        size: 0.3,
        tail: TAIL,
        lift: new Vector3(),
        event: false,
      });
    const rr = rng(99);
    for (let i = 0; i < this.q.downloads; i++) {
      this.dlPhase[i] = rr();
      this.dlSpeed[i] = 0.1 + rr() * 0.07;
      this.dlOff[i * 3] = gauss(rr) * 0.3;
      this.dlOff[i * 3 + 1] = gauss(rr) * 0.3;
      this.dlOff[i * 3 + 2] = gauss(rr) * 0.3;
    }
    for (let i = 0; i < BEAMS; i++)
      this.beams.push({ on: false, from: 0, to: 0, age: 0, travel: 1, dur: 3, color: new Color(), lift: new Vector3() });

    // Ripples (screen-facing rings).
    const rg = this.ripGeo;
    rg.setAttribute('position', new BufferAttribute(this.ripPos, 3).setUsage(DynamicDrawUsage));
    rg.setAttribute('color', new BufferAttribute(this.ripCol, 3).setUsage(DynamicDrawUsage));
    rg.setAttribute('size', new BufferAttribute(this.ripSize, 1).setUsage(DynamicDrawUsage));
    rg.setAttribute('aW', new BufferAttribute(this.ripW, 1).setUsage(DynamicDrawUsage));
    const rm = rippleMaterial();
    const rp = new Points(rg, rm);
    rp.frustumCulled = false;
    rp.renderOrder = 2;
    this.group.add(rp);
    this.disposables.push(rg, rm);
  }

  private isUnder(b: Body, root: number): boolean {
    return isUnder(this.bodies, b, root);
  }
  private isUnderOld(b: Body, root: number): boolean {
    let p = b.parent;
    for (let i = 0; p >= 0 && i < 8; i++) {
      if (p === root) return true;
      p = this.bodies[p].parent;
    }
    return false;
  }

  refresh(): void {
    refreshUniverse(this);
  }



  /** Applies the adaptive dust level without a rebuild: draw a prefix (points are randomly ordered). */
  setDust(f: number): void {
    for (const geo of this.dustGeos) {
      const n = geo.getAttribute('position').count;
      geo.setDrawRange(0, Math.round(n * f));
    }
  }

  // ---------------------------------------------------------------- events

  /** Returns true when the event was drawn (beam, flare or agent pulse). */
  event(ev: LabEvent): boolean {
    const to = ev.target ? this.byId.get(ev.target) : undefined;
    let from = ev.actor ? this.byId.get(ev.actor) : undefined;
    if (from !== undefined && this.bodies[from].kind === 'agent') this.bodies[from].think = 1;
    if (to === undefined) return from !== undefined && this.bodies[from].kind === 'agent';
    if (from === undefined || from === to) from = from === to && to !== 0 ? this.bodies[to].parent : 0;
    if (from < 0) from = 0;
    const agent = this.bodies[from].kind === 'agent';
    // A crit event that points at a body is a supernova unless the source asked for something else.
    const fx: Fx | undefined = ev.fx ?? (ev.level === 'crit' ? 'nova' : undefined);
    // Severity colours only for real severity; agent actions wear the agent's accent; the rest is neutral light.
    const col = fx === 'deploy' && ev.level !== 'crit' ? DEPLOY_C : ev.level === 'crit' ? STATUS.crit : ev.level === 'warn' ? STATUS.warn : agent ? AGENT_C : NEUTRAL;
    const c = launch(this, from, to, col, true);
    if (c && fx) {
      c.fx = fx;
      if (fx === 'deploy') {
        // Bigger, slower and brighter than an ordinary event: you should see it cross the sky.
        c.size *= 1.9;
        c.dur *= 1.4;
        c.tail = TAIL;
      }
    }
    if (c && (agent || ev.level !== 'info' || fx === 'deploy')) beam(this, from, to, col, c);
    return true;
  }

  /** A light thread that draws itself behind the comet head, lingers, then fades. */

  setSpotlight(i: number): void {
    this.spotlit = i;
  }

  // ---------------------------------------------------------------- per frame

  /** Orchestrates the per-concern writers; the ORDER matters (glow slots are laid out sequentially, comets use Math.random). */
  update(t: number, dt: number, motion: number, focus = 0): void {
    const sp = this.spotlit;
    const sh = sp >= 0 ? hostOf(this.bodies, sp) : -1;
    this.focus = sp >= 0 ? focus : 0;
    this.spotHost = sh;
    stepBodies(this, t, dt, dt * motion);
    writeInstances(this, t, dt);
    updateGalaxyUniforms(this, t, sp, sh, focus);
    updateTrails(this);
    this.edgeMat.uniforms.uDim.value = 1 - 0.6 * this.focus;
    let k = writeBodyGlow(this, t, sp);
    k = writeSunAndGpuGlow(this, t, k);
    updateLinks(this);
    k = writePackets(this, t, k);
    spawnAmbient(this, t);
    k = writeComets(this, dt, k);
    k = writeBeams(this, dt, k);
    k = writeDownloads(this, t, k);
    emitSparks(this, dt);
    k = writeSparks(this, dt, k);
    writeGateway(this, t, k);
    flushGlow(this);
    updateRipples(this, t);
  }

  /** Index of the host (galaxy) body this body lives in, or -1. */
  hostOf(i: number): number {
    return hostOf(this.bodies, i);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.group.removeFromParent();
  }
}
