// Builds the cosmic layout from the entity graph (see the mapping table in AGENTS.md) and animates it.
// Geometry is (re)built only when the topology changes; per frame we only write into preallocated
// typed arrays (instance matrices, glow sprites, edge packets, comets), so steady state allocates nothing.
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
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
  Points,
  Quaternion,
  RingGeometry,
  SphereGeometry,
  Vector3,
} from 'three';
import type { ShaderMaterial } from 'three';
import type { Entity, Kind, LabEvent } from '@labsky/model';
import type { Store } from '../state.ts';
import { glowMaterial, orbitDustMaterial, planetMaterial } from './materials.ts';
import { GALAXY, STATUS, bodyColor, catColor, clamp, gauss, hash, rng } from './util.ts';

const TAU = Math.PI * 2;
const MESH_PLANET = 0;
const MESH_MOON = 1;
const MESH_NONE = 2;
const COMETS = 40;
const TAIL = 14;
const MAX_EDGE_PKTS = 900;
const EDGE_SEGS = 18;

export interface Body {
  id: string;
  kind: Kind | string;
  e: Entity;
  parent: number; // body index; -1 = origin
  r: number;
  theta: number;
  omega: number;
  lift: number; // offset along the orbit normal
  ax: Vector3;
  bx: Vector3;
  nx: Vector3;
  size: number;
  targetSize: number;
  color: Color;
  glow: number;
  pos: Vector3;
  mesh: number;
  inst: number;
  galaxy: number; // galaxy index when this body is a host
  flash: number;
  flashColor: Color;
  phase: number;
  busy: number; // 0..1 activity, for spotlight picking and orbit speed
  fixed: boolean; // absolute-time orbit (disks: must stay in phase with the belt shader)
  tint: number; // galaxy palette index (hosts)
  ring?: Mesh;
}

interface Galaxy {
  body: number;
  radius: number;
  spin: number;
  points: Points;
  mat: ShaderMaterial;
  colors: BufferAttribute;
  belt: { disk: number; start: number; count: number }[];
}

interface Comet {
  on: boolean;
  from: number;
  to: number;
  t: number;
  dur: number;
  color: Color;
  size: number;
  tail: number;
  lift: Vector3;
  event: boolean;
}

interface Pkt {
  edge: number;
  phase: number;
  speed: number;
  rev: boolean;
}

interface EdgeRec {
  a: number;
  b: number;
  rate: number;
  color: Color;
}

export interface Quality {
  dust: number; // 1 = full budget, 0.5 = half
}

const tmpA = new Vector3();
const tmpB = new Vector3();
const tmpC = new Vector3();
const tmpD = new Vector3();
const tmpCol = new Color();
const UP = new Vector3(0, 1, 0);
const WARM = new Color('#ffe0b0');
const WHITE = new Color(1, 1, 1);
const PINK = new Color('#ff7ab0');
const AMBIENT = new Color('#7fc8ff');
const ORANGE = new Color('#ff8a3d');

function descend(store: Store, e: Entity, kind: string): Entity | undefined {
  let p = e.parent ? store.entities.get(e.parent) : undefined;
  for (let i = 0; p && i < 8; i++) {
    if (p.kind === kind) return p;
    p = p.parent ? store.entities.get(p.parent) : undefined;
  }
  return undefined;
}

function logSize(bytes: number | undefined, unit: number, base: number, step: number, max: number): number {
  if (!bytes || bytes <= 0) return 0;
  return base + step * clamp(Math.log2(bytes / unit), 0, max);
}

export class Universe {
  group = new Group();
  bodies: Body[] = [];
  byId = new Map<string, number>();
  galaxies: Galaxy[] = [];
  extent = 40;
  center = new Vector3();
  private planets!: InstancedMesh;
  private moons!: InstancedMesh;
  private glowGeo = new BufferGeometry();
  private glowPos!: Float32Array;
  private glowCol!: Float32Array;
  private glowSize!: Float32Array;
  private lineGeo = new BufferGeometry();
  private linePos!: Float32Array;
  private edges: EdgeRec[] = [];
  private pkts: Pkt[] = [];
  private comets: Comet[] = [];
  private nextAmbient = 0;
  private spotlit = -1;
  private disposables: { dispose(): void }[] = [];
  private store: Store;
  private sun!: Mesh;
  private dustMats: ShaderMaterial[] = [];
  private dustGeos: BufferGeometry[] = [];
  private agents: number[] = [];

  constructor(store: Store, q: Quality) {
    this.store = store;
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
      const k = p + '|' + (e.kind === 'disk' ? 'disk' : e.kind === 'client' ? 'client' : e.kind === 'device' ? 'device' : 'o');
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
      phase: 0,
      busy: 0,
      fixed: false,
      tint: 0,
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
    const grp = e.kind === 'disk' ? 'disk' : e.kind === 'client' ? 'client' : e.kind === 'device' ? 'device' : 'o';
    const nk = count.get(p.id + '|' + grp) || 1;
    let ax = p.ax;
    let bx = p.bx;
    let rad: number;
    let omega: number;
    let mesh: number = MESH_NONE;
    let size = 0.3;
    const pk = p.kind;
    const tilt = (amt: number) => {
      const qq = new Quaternion().setFromEuler(new Euler((r() - 0.5) * amt, r() * TAU, (r() - 0.5) * amt));
      ax = p.ax.clone().applyQuaternion(qq);
      bx = p.bx.clone().applyQuaternion(qq);
    };
    const kind = e.kind;
    const planetLike = kind === 'stack' || kind === 'agent' || !KNOWN.has(kind);
    if (kind === 'stack') size = 0.5;
    else if (kind === 'service') size = 0.17;
    else if (kind === 'device') size = 0.32;
    else if (kind === 'agent') size = 0.75;
    else if (kind === 'client') size = 0.09;
    else if (kind === 'disk') size = 0.12;
    else if (kind === 'probe') size = 0.14;
    else size = 0.32;
    if (planetLike) mesh = MESH_PLANET;
    else if (kind === 'service' || kind === 'device') mesh = MESH_MOON;

    if (pk === 'host') {
      const g = this.galaxies[p.galaxy];
      const gr = g.radius;
      if (kind === 'disk') {
        rad = gr * 1.12;
        omega = g.spin * 0.7;
      } else {
        // Spread children evenly in radius so planets don't collide; jitter keeps it organic.
        rad = gr * (0.26 + 0.64 * ((rk + 0.3 + r() * 0.4) / nk));
        omega = (0.05 / Math.sqrt(rad / gr)) * (0.8 + r() * 0.4);
      }
    } else if (pk === 'core') {
      ax = new Vector3(1, 0, 0);
      bx = new Vector3(0, 0, 1);
      if (kind === 'device') {
        rad = 7 + 1.4 * rk;
        omega = 0.05 + r() * 0.02;
        tilt(0.5);
      } else if (kind === 'client') {
        rad = 3.4 + r() * 2.4;
        omega = 0.15 + r() * 0.25;
        tilt(2.4);
      } else if (kind === 'agent') {
        rad = Math.max(14, R * 0.42);
        omega = 0.03;
        tilt(0.7);
      } else if (kind === 'probe') {
        rad = R * (0.5 + r() * 0.15);
        omega = 0.01;
        tilt(0.6);
      } else {
        rad = R * (0.25 + 0.2 * ((rk + r()) / nk));
        omega = 0.03 + r() * 0.02;
        tilt(0.4);
      }
    } else if (pk === 'device') {
      rad = 0.9 + r() * 1.7;
      omega = (0.25 + r() * 0.5) * (r() < 0.15 ? -1 : 1);
      tilt(3);
    } else {
      // Moons / small companions of a planet-like parent.
      const base = p.size * 1.7 + 0.35;
      rad = base + 0.42 * rk + r() * 0.15;
      omega = 0.5 / Math.sqrt(rad) * (0.8 + r() * 0.4);
      tilt(kind === 'client' ? 3 : 0.7);
    }
    const idx = this.addBody(e, pi, rad, r() * TAU, omega, ax, bx, size, mesh);
    const b = this.bodies[idx];
    b.phase = r() * TAU;
    if (kind === 'disk' && pk === 'host') {
      b.fixed = true;
      b.theta = (rk / nk) * TAU + r() * 0.4;
    }
    if (pk === 'host' && kind !== 'disk') b.lift = gauss(r) * 0.25;
    if (kind === 'agent') this.agents.push(idx);
  }

  private buildMeshes(): void {
    let np = 0;
    let nm = 0;
    for (const b of this.bodies) {
      if (b.mesh === MESH_PLANET) b.inst = np++;
      else if (b.mesh === MESH_MOON) b.inst = nm++;
    }
    const mat = planetMaterial();
    const pg = new IcosahedronGeometry(1, 3);
    const mg = new IcosahedronGeometry(1, 2);
    this.planets = new InstancedMesh(pg, mat, Math.max(1, np));
    this.moons = new InstancedMesh(mg, mat, Math.max(1, nm));
    for (const m of [this.planets, this.moons]) {
      m.count = m === this.planets ? np : nm;
      m.instanceMatrix.setUsage(DynamicDrawUsage);
      m.instanceColor = new InstancedBufferAttribute(new Float32Array(m.instanceMatrix.count * 3), 3);
      m.instanceColor.setUsage(DynamicDrawUsage);
      m.frustumCulled = false;
      this.group.add(m);
    }
    this.disposables.push(mat, pg, mg, this.planets, this.moons);

    // Sun.
    const sg = new SphereGeometry(1.1, 32, 16);
    const sm = new MeshBasicMaterial({ color: new Color('#ffe2b0').multiplyScalar(0.85) });
    this.sun = new Mesh(sg, sm);
    this.group.add(this.sun);
    this.disposables.push(sg, sm);

    // Agent rings.
    if (this.agents.length) {
      const rg = new RingGeometry(1.55, 1.75, 96);
      const rm = new MeshBasicMaterial({
        color: new Color('#d9c8ff'),
        transparent: true,
        opacity: 0.8,
        blending: AdditiveBlending,
        depthWrite: false,
        side: DoubleSide,
      });
      this.disposables.push(rg, rm);
      for (const i of this.agents) {
        const ring = new Mesh(rg, rm);
        const r = rng(hash(this.bodies[i].id) ^ 77);
        ring.rotation.set(Math.PI / 2 + (r() - 0.5) * 0.9, 0, (r() - 0.5) * 0.9);
        this.bodies[i].ring = ring;
        this.group.add(ring);
      }
    }
  }

  private buildGalaxies(q: Quality): void {
    const budget = 13000 * q.dust;
    const want = this.galaxies.map((g) => {
      let d = 0;
      for (const x of this.bodies) if (this.isUnder(x, g.body)) d++;
      return Math.min(6500, 2200 + 140 * d);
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
      const perDisk = Math.round(160 * q.dust);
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

  /** Faint instrument rings (host orbit with ticks, device orbit): calm structure, no labels. */
  private buildGuides(R: number): void {
    const v: number[] = [];
    const circle = (rad: number, seg: number) => {
      for (let i = 0; i < seg; i++) {
        const a0 = (i / seg) * TAU;
        const a1 = ((i + 1) / seg) * TAU;
        v.push(Math.cos(a0) * rad, 0, Math.sin(a0) * rad, Math.cos(a1) * rad, 0, Math.sin(a1) * rad);
      }
    };
    if (this.galaxies.length) {
      circle(R, 160);
      for (let i = 0; i < 72; i++) {
        const a = (i / 72) * TAU;
        const l = i % 6 === 0 ? 1.4 : 0.6;
        v.push(Math.cos(a) * R, 0, Math.sin(a) * R, Math.cos(a) * (R + l), 0, Math.sin(a) * (R + l));
      }
    }
    if (this.bodies.some((b) => b.kind === 'device')) circle(7.5, 96);
    circle(3, 64);
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(new Float32Array(v), 3));
    const mat = new LineBasicMaterial({
      color: new Color('#5f8fd8'),
      transparent: true,
      opacity: 0.16,
      blending: AdditiveBlending,
      depthWrite: false,
    });
    const lines = new LineSegments(geo, mat);
    this.group.add(lines);
    this.disposables.push(geo, mat);
  }

  /** Corona around the sun + a faint inter-galactic disc so even one host fills the frame. */
  private buildCoreDust(q: Quality, R: number): void {
    const r = rng(1337);
    const nC = Math.round(500 * q.dust);
    const nD = Math.round(2400 * q.dust);
    const total = nC + nD;
    const pos = new Float32Array(total * 3);
    const misc = new Float32Array(total * 3);
    const col = new Float32Array(total * 3);
    const disc = new Color('#5b6fd6');
    const disc2 = new Color('#9a5bd6');
    for (let i = 0; i < total; i++) {
      let rr: number;
      let y: number;
      let om: number;
      let sz: number;
      if (i < nC) {
        rr = 1.7 + Math.pow(r(), 2) * 3.2;
        y = gauss(r) * 0.9 * (1 - (rr - 1.7) / 4);
        om = 0.25 + r() * 0.35;
        tmpCol.copy(WARM).lerp(ORANGE, r()).multiplyScalar(0.12 + r() * 0.2);
        sz = 0.08 + r() * 0.16;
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
      col[i * 3] = tmpCol.r;
      col[i * 3 + 1] = tmpCol.g;
      col[i * 3 + 2] = tmpCol.b;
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
    const add = (a: number | undefined, b: number | undefined, rate: number, color: Color) => {
      if (a === undefined || b === undefined || a === b || this.edges.length >= 300) return;
      this.edges.push({ a, b, rate, color });
    };
    const net = new Color('#4fb8ff');
    for (const g of this.galaxies) add(0, g.body, -1, net);
    for (let i = 0; i < this.bodies.length; i++) if (this.bodies[i].kind === 'device') add(0, i, -1, net);
    const flow = new Color('#9f8bff');
    for (const e of s.edges) {
      const a = this.byId.get(e.from);
      const b = this.byId.get(e.to);
      if (a === undefined || b === undefined) continue;
      if (this.bodies[a].kind === 'client' || this.bodies[b].kind === 'client') continue;
      add(a, b, e.rate || 0, e.kind === 'flow' ? flow : net);
    }
    // Packets proportional to (log) rate within a fixed pool.
    this.pkts = [];
    const r = rng(4242);
    for (let i = 0; i < this.edges.length; i++) {
      const ed = this.edges[i];
      const rate = ed.rate < 0 ? this.hostRate(ed.b) : ed.rate;
      const n = Math.round(clamp(3 + 3 * Math.log10(1 + rate / 1000), 3, 16));
      for (let k = 0; k < n && this.pkts.length < MAX_EDGE_PKTS; k++) {
        this.pkts.push({ edge: i, phase: r(), speed: 0.12 + r() * 0.12, rev: r() < 0.4 });
      }
    }
    this.linePos = new Float32Array(this.edges.length * EDGE_SEGS * 6);
    this.lineGeo.setAttribute('position', new BufferAttribute(this.linePos, 3).setUsage(DynamicDrawUsage));
    const lc = new Float32Array(this.edges.length * EDGE_SEGS * 6);
    for (let i = 0; i < this.edges.length; i++) {
      const c = this.edges[i].color;
      for (let k = 0; k < EDGE_SEGS * 2; k++) {
        // Fade towards the ends so lines read as light paths, not wires.
        const t = Math.floor((k + 1) / 2) / EDGE_SEGS;
        const f = Math.sin(t * Math.PI) * 0.75 + 0.1;
        const o = (i * EDGE_SEGS * 2 + k) * 3;
        lc[o] = c.r * f;
        lc[o + 1] = c.g * f;
        lc[o + 2] = c.b * f;
      }
    }
    this.lineGeo.setAttribute('color', new BufferAttribute(lc, 3));
    const lm = new LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.38,
      blending: AdditiveBlending,
      depthWrite: false,
    });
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
    const n = this.bodies.length + 2 + MAX_EDGE_PKTS + COMETS * TAIL;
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
  }

  private isUnder(b: Body, root: number): boolean {
    let p = b.parent;
    for (let i = 0; p >= 0 && i < 8; i++) {
      if (p === root) return true;
      p = this.bodies[p].parent;
    }
    return false;
  }

  // ---------------------------------------------------------------- data refresh (on deltas)

  /** Bodies currently in crit (refreshed on data changes, read every frame by the autopilot). */
  crits: number[] = [];

  refresh(): void {
    const s = this.store;
    this.crits.length = 0;
    const down = new Set(s.sources.filter((x) => !x.ok).map((x) => x.id));
    for (let bi = 0; bi < this.bodies.length; bi++) {
      const b = this.bodies[bi];
      const e = (b.id && s.entities.get(b.id)) || b.e;
      b.e = e;
      const m = e.metrics || {};
      const dim = down.has(e.source);
      b.glow = bodyColor(e, b.color, dim);
      const cpu = m.cpu ?? 0;
      const net = (m.rx || 0) + (m.tx || 0);
      b.busy = clamp(Math.max(cpu, Math.log10(1 + net) / 8), 0, 1);
      if (b.kind === 'stack') b.targetSize = logSize(m.memBytes, 32 * 2 ** 20, 0.34, 0.16, 8) || 0.5;
      else if (b.kind === 'service') b.targetSize = logSize(m.memBytes, 16 * 2 ** 20, 0.12, 0.04, 6) || 0.17;
      if (b.kind === 'disk' && b.e.status === 'ok') b.color.set('#8d9cb8');
      if (b.kind === 'client' && !e.category) b.color.set('#a8c8ff');
      if (b.kind === 'agent') b.color.lerp(WHITE, 0.45);
      if (e.status === 'crit' && b.kind !== 'client') this.crits.push(bi);
    }
    for (const g of this.galaxies) {
      const hb = this.bodies[g.body];
      const st = hb.e.status;
      g.mat.uniforms.uTintAmt.value = st === 'warn' ? 0.6 : st === 'crit' ? 0.85 : 0;
      (g.mat.uniforms.uTint.value as Color).copy(st === 'crit' ? STATUS.crit : STATUS.warn);
      g.mat.userData.bright = st === 'down' || down.has(hb.e.source) ? 0.3 : 1;
      // Belt arcs take their disk's status colour.
      for (const seg of g.belt) {
        const db = this.bodies[seg.disk];
        const rr = rng(hash(db.id));
        for (let k = 0; k < seg.count; k++) {
          const o = (seg.start + k) * 3;
          const f = 0.35 + rr() * 0.5;
          g.colors.array[o] = db.color.r * f;
          g.colors.array[o + 1] = db.color.g * f;
          g.colors.array[o + 2] = db.color.b * f;
        }
      }
      if (g.belt.length) g.colors.needsUpdate = true;
    }
  }

  /** Applies the adaptive dust level without a rebuild: draw a prefix (points are randomly ordered). */
  setDust(f: number): void {
    for (const geo of this.dustGeos) {
      const n = geo.getAttribute('position').count;
      geo.setDrawRange(0, Math.round(n * f));
    }
  }

  // ---------------------------------------------------------------- events

  event(ev: LabEvent): void {
    const to = ev.target ? this.byId.get(ev.target) : undefined;
    if (to === undefined) return;
    let from = ev.actor ? this.byId.get(ev.actor) : undefined;
    if (from === undefined) {
      for (const a of this.agents) if (this.bodies[a].e.source === ev.source) from = a;
    }
    if (from === undefined || from === to) from = from === to && to !== 0 ? this.bodies[to].parent : 0;
    if (from < 0) from = 0;
    const col =
      ev.level === 'crit' ? STATUS.crit : ev.level === 'warn' ? STATUS.warn : this.bodies[from].kind === 'agent' ? tmpCol.set('#d6c4ff') : tmpCol.set('#9fe6ff');
    this.launch(from, to, col, true);
  }

  private launch(from: number, to: number, col: Color, event: boolean): void {
    let c: Comet | undefined;
    for (const x of this.comets) if (!x.on) { c = x; break; }
    if (!c && event) {
      // Events beat ambient traffic: recycle the oldest ambient comet.
      for (const x of this.comets) if (!x.event && (!c || x.t > c.t)) c = x;
    }
    if (!c) return;
    const a = this.bodies[from].pos;
    const b = this.bodies[to].pos;
    const d = a.distanceTo(b);
    c.on = true;
    c.from = from;
    c.to = to;
    c.t = 0;
    c.event = event;
    c.dur = event ? clamp(0.9 + d * 0.035, 1.1, 2.6) : clamp(0.6 + d * 0.05, 0.6, 2.2);
    c.color.copy(col);
    c.size = event ? 0.55 : 0.2;
    c.tail = event ? TAIL : 7;
    const r = Math.random;
    c.lift.set(r() - 0.5, 0.8 + r() * 0.6, r() - 0.5).normalize().multiplyScalar(d * (event ? 0.28 : 0.18));
  }

  setSpotlight(i: number): void {
    this.spotlit = i;
  }

  // ---------------------------------------------------------------- per frame

  update(t: number, dt: number, motion: number, focus = 0): void {
    const B = this.bodies;
    const sp = this.spotlit;
    const sh = sp >= 0 ? this.hostOf(sp) : -1;
    this.focus = sp >= 0 ? focus : 0;
    this.spotHost = sh;
    const mdt = dt * motion;
    // Positions, parents first (bodies were appended in dependency order).
    for (let i = 0; i < B.length; i++) {
      const b = B[i];
      if (b.parent < 0) continue; // core and hosts are fixed
      const p = B[b.parent];
      const ang = b.fixed ? b.theta + t * b.omega : (b.theta += mdt * b.omega * (0.75 + b.busy * 0.8));
      const r = b.r;
      const c = Math.cos(ang) * r;
      const s = Math.sin(ang) * r;
      b.pos.set(
        p.pos.x + b.ax.x * c + b.bx.x * s + b.nx.x * b.lift,
        p.pos.y + b.ax.y * c + b.bx.y * s + b.nx.y * b.lift,
        p.pos.z + b.ax.z * c + b.bx.z * s + b.nx.z * b.lift,
      );
      b.size += (b.targetSize - b.size) * Math.min(1, dt * 2);
      if (b.flash > 0) b.flash = Math.max(0, b.flash - dt * 0.9);
    }

    // Instances.
    const pm = this.planets.instanceMatrix.array as Float32Array;
    const mm = this.moons.instanceMatrix.array as Float32Array;
    const pc = this.planets.instanceColor!.array as Float32Array;
    const mc = this.moons.instanceColor!.array as Float32Array;
    for (let i = 0; i < B.length; i++) {
      const b = B[i];
      if (b.mesh === MESH_NONE) continue;
      const arr = b.mesh === MESH_PLANET ? pm : mm;
      const carr = b.mesh === MESH_PLANET ? pc : mc;
      const o = b.inst * 16;
      const s = b.size;
      arr[o] = s; arr[o + 1] = 0; arr[o + 2] = 0; arr[o + 3] = 0;
      arr[o + 4] = 0; arr[o + 5] = s; arr[o + 6] = 0; arr[o + 7] = 0;
      arr[o + 8] = 0; arr[o + 9] = 0; arr[o + 10] = s; arr[o + 11] = 0;
      arr[o + 12] = b.pos.x; arr[o + 13] = b.pos.y; arr[o + 14] = b.pos.z; arr[o + 15] = 1;
      const f = (b.e.status === 'crit' ? 0.75 + 0.35 * Math.sin(t * 5) : 1) * this.dimOf(i);
      const co = b.inst * 3;
      carr[co] = (b.color.r + b.flashColor.r * b.flash) * f;
      carr[co + 1] = (b.color.g + b.flashColor.g * b.flash) * f;
      carr[co + 2] = (b.color.b + b.flashColor.b * b.flash) * f;
      if (b.ring) {
        b.ring.position.copy(b.pos);
        b.ring.scale.setScalar(s * 1.25);
      }
    }
    this.planets.instanceMatrix.needsUpdate = true;
    this.moons.instanceMatrix.needsUpdate = true;
    this.planets.instanceColor!.needsUpdate = true;
    this.moons.instanceColor!.needsUpdate = true;

    // Galaxy cores breathe with host CPU.
    for (const g of this.galaxies) {
      const cpu = this.bodies[g.body].e.metrics?.cpu ?? 0.2;
      const base = g.mat.userData.bright ?? 1;
      g.mat.uniforms.uBright.value = base * (g.body === sh ? 1 : 1 - 0.55 * focus * (sp >= 0 ? 1 : 0));
      g.mat.uniforms.uCore.value = 0.85 + cpu * 0.9 + Math.sin(t * (0.8 + cpu * 2.5)) * 0.18 * (0.3 + cpu);
    }
    const coreCpu = B[0].e.metrics?.cpu ?? 0.2;
    this.sun.scale.setScalar(1 + Math.sin(t * 1.3) * 0.03 * (1 + coreCpu));

    // Glow sprites.
    const gp = this.glowPos;
    const gc = this.glowCol;
    const gs = this.glowSize;
    let k = 0;
    for (let i = 0; i < B.length; i++, k++) {
      const b = B[i];
      gp[k * 3] = b.pos.x;
      gp[k * 3 + 1] = b.pos.y;
      gp[k * 3 + 2] = b.pos.z;
      let size: number;
      let inten = b.glow;
      switch (b.kind) {
        case 'core':
          size = 7;
          inten = 0.4;
          break;
        case 'host': {
          const cpu = b.e.metrics?.cpu ?? 0.2;
          size = this.galaxies[b.galaxy].radius * (0.3 + 0.07 * Math.sin(t * (0.8 + cpu * 2.5)) * (0.3 + cpu));
          inten = 0.22 * b.glow;
          break;
        }
        case 'client':
          size = 0.5;
          inten *= 0.8;
          break;
        case 'disk':
          size = 0.6;
          inten *= 0.7;
          break;
        case 'probe': {
          const blink = Math.pow(Math.max(0, Math.sin(t * 2.2 + b.phase)), 12);
          size = 0.6 + 1.6 * blink;
          inten *= 0.4 + 1.2 * blink;
          break;
        }
        default:
          size = b.size * (b.kind === 'agent' ? 6 : 3.2);
          inten *= 0.75;
      }
      const st = b.e.status;
      if (st === 'crit') {
        const pulse = 0.5 + 0.5 * Math.sin(t * 4);
        size *= 1.8 + 1.4 * pulse;
        inten *= 0.6 + 0.6 * pulse;
      } else if (st === 'warn') size *= 1.5;
      if (i === this.spotlit) size *= 1.25;
      inten *= this.dimOf(i);
      size *= 1 + b.flash * 2.5;
      const cc = b.kind === 'core' ? WARM : b.kind === 'host' ? tmpCol.copy(WARM).lerp(b.color, st === 'ok' ? 0 : 0.8) : b.color;
      gc[k * 3] = (cc.r + b.flashColor.r * b.flash * 1.5) * inten;
      gc[k * 3 + 1] = (cc.g + b.flashColor.g * b.flash * 1.5) * inten;
      gc[k * 3 + 2] = (cc.b + b.flashColor.b * b.flash * 1.5) * inten;
      gs[k] = size;
    }
    // Two extra sun halos: a broad warm one and a tight white core.
    const sunHalo = 1 + Math.sin(t * 0.9) * 0.05 * (1 + coreCpu);
    this.setGlow(k++, 0, 0, 0, 1.0, 0.55, 0.22, 15 * sunHalo, 0.2 * this.dimOf(0));
    this.setGlow(k++, 0, 0, 0, 1.0, 0.92, 0.8, 3.2, 0.45 * this.dimOf(0));

    // Edges: curved light paths + packets.
    const lp = this.linePos;
    for (let e = 0; e < this.edges.length; e++) {
      const ed = this.edges[e];
      const a = B[ed.a].pos;
      const b = B[ed.b].pos;
      ctrl(a, b, tmpC);
      for (let sgi = 0; sgi < EDGE_SEGS; sgi++) {
        bez(a, tmpC, b, sgi / EDGE_SEGS, tmpA);
        bez(a, tmpC, b, (sgi + 1) / EDGE_SEGS, tmpB);
        const o = (e * EDGE_SEGS + sgi) * 6;
        lp[o] = tmpA.x; lp[o + 1] = tmpA.y; lp[o + 2] = tmpA.z;
        lp[o + 3] = tmpB.x; lp[o + 4] = tmpB.y; lp[o + 5] = tmpB.z;
      }
    }
    (this.lineGeo.getAttribute('position') as BufferAttribute).needsUpdate = true;
    for (let p = 0; p < MAX_EDGE_PKTS; p++, k++) {
      const pk = this.pkts[p];
      if (!pk) {
        gs[k] = 0;
        continue;
      }
      const ed = this.edges[pk.edge];
      const a = B[ed.a].pos;
      const b = B[ed.b].pos;
      let u = (pk.phase + t * pk.speed) % 1;
      if (pk.rev) u = 1 - u;
      ctrl(a, b, tmpC);
      bez(a, tmpC, b, u, tmpA);
      const f = Math.sin(u * Math.PI);
      const c = pk.rev ? WARM : ed.color;
      this.setGlow(k, tmpA.x, tmpA.y, tmpA.z, c.r, c.g, c.b, 0.42, 0.9 * f);
    }

    // Ambient traffic: small packets hopping between bodies so a quiet lab still feels alive.
    if (t > this.nextAmbient && B.length > 1) {
      const rate = clamp(1.2 + B.length * 0.03, 1.2, 5);
      this.nextAmbient = t + (0.4 + Math.random()) / rate;
      const i = 1 + Math.floor(Math.random() * (B.length - 1));
      const b = B[i];
      if (b.parent >= 0 && b.e.status !== 'down') {
        const out = Math.random() < 0.5;
        this.launch(out ? b.parent : i, out ? i : b.parent, b.kind === 'client' ? AMBIENT : b.color, false);
      }
    }
    // Comets.
    for (let ci = 0; ci < COMETS; ci++) {
      const c = this.comets[ci];
      if (c.on) {
        c.t += dt / c.dur;
        if (c.t >= 1) {
          c.on = false;
          if (c.event) {
            const tb = B[c.to];
            tb.flash = 1;
            tb.flashColor.copy(c.color);
          }
        }
      }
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
        this.setGlow(k, tmpA.x, tmpA.y, tmpA.z, c.color.r, c.color.g, c.color.b, c.size * (0.5 + 0.5 * fall), inten);
      }
    }
    for (const n of GLOW_ATTRS) (this.glowGeo.getAttribute(n) as BufferAttribute).needsUpdate = true;
  }

  private setGlow(k: number, x: number, y: number, z: number, r: number, g: number, b: number, size: number, inten: number): void {
    const o = k * 3;
    this.glowPos[o] = x;
    this.glowPos[o + 1] = y;
    this.glowPos[o + 2] = z;
    this.glowCol[o] = r * inten;
    this.glowCol[o + 1] = g * inten;
    this.glowCol[o + 2] = b * inten;
    this.glowSize[k] = size;
  }

  private focus = 0;
  private spotHost = -1;

  /** Bodies outside the spotlight's subtree dim by up to 50% while focused. */
  private dimOf(i: number): number {
    const sp = this.spotlit;
    if (this.focus <= 0 || sp < 0) return 1;
    if (i === sp || this.bodies[i].parent === sp || (this.spotHost === sp && this.hostOf(i) === sp)) return 1;
    return 1 - 0.5 * this.focus;
  }

  /** Index of the host (galaxy) body this body lives in, or -1. */
  hostOf(i: number): number {
    for (let d = 0; i >= 0 && d < 8; d++) {
      if (this.bodies[i].kind === 'host') return i;
      i = this.bodies[i].parent;
    }
    return -1;
  }

  /** Spotlight framing distance for a body. */
  frameDist(i: number): number {
    const b = this.bodies[i];
    if (b.kind === 'host') return this.galaxies[b.galaxy].radius * 2.3;
    if (b.kind === 'core') return 26;
    let moons = 0;
    for (const x of this.bodies) if (x.parent === i) moons = Math.max(moons, x.r);
    return Math.max(7, (Math.max(b.size, moons) + 1) * 4.2);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.group.removeFromParent();
  }
}

const GLOW_ATTRS = ['position', 'color', 'size'];
const KNOWN = new Set(['core', 'host', 'stack', 'service', 'device', 'client', 'disk', 'agent', 'probe']);

function ctrl(a: Vector3, b: Vector3, out: Vector3): void {
  const d = a.distanceTo(b);
  out.addVectors(a, b).multiplyScalar(0.5).addScaledVector(UP, d * 0.16);
}

function bez(a: Vector3, c: Vector3, b: Vector3, u: number, out: Vector3): void {
  const v = 1 - u;
  const w0 = v * v;
  const w1 = 2 * v * u;
  const w2 = u * u;
  out.set(a.x * w0 + c.x * w1 + b.x * w2, a.y * w0 + c.y * w1 + b.y * w2, a.z * w0 + c.z * w1 + b.z * w2);
}

function easeInOut(u: number): number {
  return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
}

export { catColor };