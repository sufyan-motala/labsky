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
import { GALAXY, STATUS, bodyColor, catColor, clamp, gauss, hash, rng } from './util.ts';

const TAU = Math.PI * 2;
const MESH_PLANET = 0;
const MESH_MOON = 1;
const MESH_NONE = 2;
const COMETS = 40;
const TAIL = 14;
const BEAMS = 8; // persistent light threads for events (agent actions draw these)
const BEAM_PTS = 96;
const MAX_SPARKS = 160; // DNS query sparks
const MAX_RIPPLES = 96;
const SPARK_LIFE = 1.5;
const SUN_R = 0.6;
const CORONA = 8;
const MAX_TRAILS = 32;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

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
  /** Supernova (1 -> 0 over NOVA_S): shock rings and a white-hot flash. Deploy (1 -> 0 over DEPLOY_S): double gold ring. */
  nova: number;
  novaColor: Color;
  deploy: number;
  phase: number;
  busy: number; // 0..1 activity, for spotlight picking and orbit speed
  fixed: boolean; // absolute-time orbit (disks: must stay in phase with the belt shader)
  tint: number; // galaxy palette index (hosts)
  halo?: Mesh[]; // agent rings
  think: number; // agent: 1 right after it acted, decays
  lift0: number;
  ang: number; // current orbit angle (orbit trails read it)
  // Optional metrics, cached on refresh (0 = absent).
  streams: number;
  dl: number;
  qps: number;
  blocked: number;
  sparkAcc: number;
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

interface Beam {
  on: boolean;
  from: number;
  to: number;
  age: number;
  travel: number;
  dur: number;
  color: Color;
  lift: Vector3;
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
  fx?: Fx; // set on event comets that end in a flourish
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

/** What a quality tier changes in the universe's geometry. TIER0 is the original (argus baseline) cost. */
export interface Quality {
  dust: number; // 1 = full budget, 0.5 = half, >1 = denser galaxies (needs a rebuild)
  edgeSegs: number; // segments per network link curve
  trailSegs: number; // segments per orbit trail
  sun: [number, number]; // sun sphere width/height segments
  ring: number; // agent halo ring segments
  downloads: number; // MAX_DL: download packets from the gateway
  packets: number; // MAX_EDGE_PKTS: packets travelling on links
}

export const TIER0: Quality = { dust: 1, edgeSegs: 18, trailSegs: 64, sun: [32, 16], ring: 128, downloads: 220, packets: 900 };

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
const NEUTRAL = new Color('#cfe2ff'); // info events: no severity colour
const AGENT_C = new Color('#c4b2ff');
const DL_C = new Color('#7fe6ff');
const GPU_C = new Color('#78ffc0');
const DEPLOY_C = new Color('#ffcf6b'); // a deploy: a golden comet
const NOVA_HOT = new Color('#fff1e6'); // a supernova's white-hot core
const NOVA_S = 3.6;
const DEPLOY_S = 2.4;
const SPARK_C = new Color('#bfe9ff');
const COOL = new Color('#b9d4ff');
const ORBIT_C = new Color('#8fa8d8');
const PROBE_C = new Color('#9fe8d0');
const TETHER_C = new Color('#a58cff');
const LINK_C = new Color('#3fe0ff');
const HOT = new Color('#ffb27a');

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
  /** Radius of the host ring (0 when there is at most one host). */
  ringR = 0;
  /** Radius of the core's own system (devices, probe belt, orphans), for framing. */
  coreR = 9;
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
  private corona!: Mesh;
  private trailIdx: number[] = [];
  /** Agent -> workload tethers, as id pairs (drawn as flowing links). */
  private tethers: string[] = [];
  private edgeMat!: ShaderMaterial;
  private trailGeo = new BufferGeometry();
  private trailPos!: Float32Array;
  private trailCol!: Float32Array;
  private dustMats: ShaderMaterial[] = [];
  private dustGeos: BufferGeometry[] = [];
  /** Agent body indices (kind agent). */
  agents: number[] = [];
  /** The internet gateway: a distant point the scene keeps in a fixed screen spot; WAN + downloads pour out of it. */
  gateway = new Vector3(0, 80, 0);
  /** World size that reads as a fixed on-screen size at the gateway's distance. */
  gwSize = 6;
  /** World units per CSS pixel at the camera's focus distance (set by the scene every frame). */
  wpp = 0.1;
  private beams: Beam[] = [];
  private ripGeo = new BufferGeometry();
  private ripPos = new Float32Array(MAX_RIPPLES * 3);
  private ripCol = new Float32Array(MAX_RIPPLES * 3);
  private ripSize = new Float32Array(MAX_RIPPLES);
  private ripW = new Float32Array(MAX_RIPPLES);
  // Metric-driven emitters (rebuilt on refresh, read every frame).
  private streamers: number[] = [];
  private sparkers: number[] = [];
  private probes: number[] = [];
  private q: Quality;
  private dlBody: Int16Array;
  private dlPhase: Float32Array;
  private dlSpeed: Float32Array;
  private dlOff: Float32Array;
  private spBody = new Int16Array(MAX_SPARKS).fill(-1);
  private spAge = new Float32Array(MAX_SPARKS);
  private spDir = new Float32Array(MAX_SPARKS * 3);
  private spRed = new Uint8Array(MAX_SPARKS);
  private spCur = 0;
  private dlList: number[] = [];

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

  /** Orbit trails follow their bodies (and moving parents); written into preallocated arrays. */
  private updateTrails(): void {
    const B = this.bodies;
    const P = this.trailPos;
    const C = this.trailCol;
    let o = 0;
    for (const i of this.trailIdx) {
      const b = B[i];
      const p = B[b.parent];
      const lift = b.halo ? b.lift0 : b.lift;
      const cx = p.pos.x + b.nx.x * lift;
      const cy = p.pos.y + b.nx.y * lift;
      const cz = p.pos.z + b.nx.z * lift;
      const dir = b.omega < 0 ? 1 : -1; // trail lies behind the direction of motion
      const d = this.dimOf(i) * (b.e.status === 'down' ? 0.3 : 1);
      // Body colour washed towards the orbit tint: related to its body, quieter than any link.
      const base = (b.kind === 'agent' ? 0.55 : b.kind === 'device' ? 0.2 : 0.3) * d;
      // The agent draws only its wake (a full ring around a whole galaxy would read as its outline); the
      // small device orbits round the sun keep only a whisper of their full circle.
      const floor = b.kind === 'agent' ? 0 : b.kind === 'device' ? 0.07 : 0.14;
      tmpCol.copy(b.color).lerp(ORBIT_C, 0.55);
      const segs = this.q.trailSegs;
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
          P[o + 3] = x; P[o + 4] = y; P[o + 5] = z;
          C[o] = C[o + 3] = tr * f;
          C[o + 1] = C[o + 4] = tg * f;
          C[o + 2] = C[o + 5] = tb * f;
          o += 6;
        }
        if (s < segs) {
          // Start of the next segment.
          P[o] = x; P[o + 1] = y; P[o + 2] = z;
        }
      }
    }
    (this.trailGeo.getAttribute('position') as BufferAttribute).needsUpdate = true;
    (this.trailGeo.getAttribute('color') as BufferAttribute).needsUpdate = true;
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
    this.streamers.length = 0;
    this.sparkers.length = 0;
    this.probes.length = 0;
    this.dlList.length = 0;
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
      // Planet size from memory, compressed: a 3 GB stack must not read as a second sun.
      if (b.kind === 'stack') b.targetSize = logSize(m.memBytes, 32 * 2 ** 20, 0.32, 0.075, 8) || 0.45;
      else if (b.kind === 'service') b.targetSize = logSize(m.memBytes, 16 * 2 ** 20, 0.12, 0.04, 6) || 0.17;
      if (b.kind === 'disk' && b.e.status === 'ok') b.color.set('#8d9cb8');
      if (b.kind === 'client' && !e.category) b.color.set('#a8c8ff');
      // Agents wear one identity colour (the HUD's agent accent) unless something is wrong with them.
      if (b.kind === 'agent') (e.status === 'ok' && !dim ? b.color.copy(AGENT_C) : b.color).lerp(WHITE, 0.12).multiplyScalar(0.42);
      if (e.status === 'crit' && b.kind !== 'client') this.crits.push(bi);
      // Metric-driven visuals exist only when the metric does (no placeholders).
      const alive = e.status !== 'down' && !dim;
      const big = b.kind === 'host' || b.kind === 'core';
      b.streams = alive && !big && m.streams && m.streams > 0 ? Math.min(4, Math.ceil(m.streams)) : 0;
      b.dl = alive && !big && m.dl && m.dl > 0 ? m.dl : 0;
      b.qps = alive && !big && m.qps && m.qps > 0 ? m.qps : 0;
      b.blocked = clamp(m.blocked ?? 0, 0, 1);
      if (b.streams) this.streamers.push(bi);
      if (b.qps) this.sparkers.push(bi);
      if (b.kind === 'probe') this.probes.push(bi);
      if (b.dl) this.dlList.push(bi);
      if (b.mesh !== MESH_NONE) {
        // Bigger bodies carry more surface detail; small moons stay clean points of light.
        const a = (b.mesh === MESH_PLANET ? this.planets : this.moons).geometry.getAttribute('aInfo') as BufferAttribute;
        a.setY(b.inst, clamp((b.targetSize - 0.1) / 0.55, 0.12, 1));
      }
    }
    (this.planets.geometry.getAttribute('aInfo') as BufferAttribute).needsUpdate = true;
    (this.moons.geometry.getAttribute('aInfo') as BufferAttribute).needsUpdate = true;
    this.assignDownloads();
    for (const g of this.galaxies) {
      const hb = this.bodies[g.body];
      const st = hb.e.status;
      g.mat.uniforms.uTintAmt.value = st === 'warn' ? 0.6 : st === 'crit' ? 0.85 : 0;
      (g.mat.uniforms.uTint.value as Color).copy(st === 'crit' ? STATUS.crit : STATUS.warn);
      g.mat.userData.bright = st === 'down' || down.has(hb.e.source) ? 0.3 : 1;
      const temp = hb.e.metrics?.temp;
      g.mat.uniforms.uHeat.value = temp == null ? 0 : clamp((temp - 50) / 30, -1, 1) * 0.8;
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

  /** Download packets: a fixed pool shared by the downloading bodies, more for faster downloads. */
  private assignDownloads(): void {
    const L = this.dlList;
    L.sort((a, b) => this.bodies[b].dl - this.bodies[a].dl);
    if (L.length > 6) L.length = 6;
    let sum = 0;
    for (const i of L) sum += clamp(Math.log10(this.bodies[i].dl / 2e4), 0.4, 4);
    let k = 0;
    for (const i of L) {
      const w = clamp(Math.log10(this.bodies[i].dl / 2e4), 0.4, 4);
      const n = Math.round(clamp((this.q.downloads * w) / Math.max(sum, 4), 10, 70));
      for (let j = 0; j < n && k < this.q.downloads; j++) this.dlBody[k++] = i;
    }
    for (; k < this.q.downloads; k++) this.dlBody[k] = -1;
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
    const c = this.launch(from, to, col, true);
    if (c && fx) {
      c.fx = fx;
      if (fx === 'deploy') {
        // Bigger, slower and brighter than an ordinary event: you should see it cross the sky.
        c.size *= 1.9;
        c.dur *= 1.4;
        c.tail = TAIL;
      }
    }
    if (c && (agent || ev.level !== 'info' || fx === 'deploy')) this.beam(from, to, col, c);
    return true;
  }

  /** A light thread that draws itself behind the comet head, lingers, then fades. */
  private beam(from: number, to: number, col: Color, c: Comet): void {
    let b: Beam | undefined;
    for (const x of this.beams) if (!x.on) { b = x; break; }
    if (!b) for (const x of this.beams) if (!b || x.age > b.age) b = x;
    if (!b) return;
    b.on = true;
    b.from = from;
    b.to = to;
    b.age = 0;
    b.travel = c.dur;
    b.dur = c.dur + 2.2;
    b.color.copy(col);
    b.lift.copy(c.lift);
  }

  private launch(from: number, to: number, col: Color, event: boolean): Comet | undefined {
    let c: Comet | undefined;
    for (const x of this.comets) if (!x.on) { c = x; break; }
    if (!c && event) {
      // Events beat ambient traffic: recycle the oldest ambient comet.
      for (const x of this.comets) if (!x.event && (!c || x.t > c.t)) c = x;
    }
    if (!c) return undefined;
    const a = this.bodies[from].pos;
    const b = this.bodies[to].pos;
    const d = a.distanceTo(b);
    c.on = true;
    c.from = from;
    c.to = to;
    c.t = 0;
    c.event = event;
    c.fx = undefined;
    c.dur = event ? clamp(0.9 + d * 0.035, 1.1, 2.6) : clamp(0.6 + d * 0.05, 0.6, 2.2);
    c.color.copy(col);
    c.size = event ? Math.max(0.55, 16 * this.wpp) : 0.2;
    c.tail = event ? TAIL : 7;
    const r = Math.random;
    c.lift.set(r() - 0.5, 0.8 + r() * 0.6, r() - 0.5).normalize().multiplyScalar(d * (event ? 0.36 : 0.18));
    return c;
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
      if (b.think > 0) b.think = Math.max(0, b.think - dt * 0.55);
      if (b.parent < 0) continue; // core and hosts are fixed
      const p = B[b.parent];
      const ang = b.fixed ? b.theta + t * b.omega : (b.theta += mdt * b.omega * (0.75 + b.busy * 0.8));
      b.ang = ang;
      const r = b.r;
      const c = Math.cos(ang) * r;
      const s = Math.sin(ang) * r;
      // Agents breathe: a slow bob above the disc.
      const lift = b.halo ? b.lift0 + Math.sin(t * 0.7 + b.phase) * 0.25 : b.lift;
      b.pos.set(
        p.pos.x + b.ax.x * c + b.bx.x * s + b.nx.x * lift,
        p.pos.y + b.ax.y * c + b.bx.y * s + b.nx.y * lift,
        p.pos.z + b.ax.z * c + b.bx.z * s + b.nx.z * lift,
      );
      b.size += (b.targetSize - b.size) * Math.min(1, dt * 2);
      if (b.flash > 0) b.flash = Math.max(0, b.flash - dt * 0.9);
      if (b.nova > 0) {
        b.nova = Math.max(0, b.nova - dt / NOVA_S);
        if (b.nova > 0.45) b.flash = Math.max(b.flash, (b.nova - 0.45) / 0.55); // the core stays white-hot for the first half
      }
      if (b.deploy > 0) b.deploy = Math.max(0, b.deploy - dt / DEPLOY_S);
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
      // The agent keeps a minimum on-screen size: it is the one body people look for.
      const s = (b.halo ? Math.max(b.size, 14 * this.wpp) : b.size) * (1 + 0.1 * b.think);
      arr[o] = s; arr[o + 1] = 0; arr[o + 2] = 0; arr[o + 3] = 0;
      arr[o + 4] = 0; arr[o + 5] = s; arr[o + 6] = 0; arr[o + 7] = 0;
      arr[o + 8] = 0; arr[o + 9] = 0; arr[o + 10] = s; arr[o + 11] = 0;
      arr[o + 12] = b.pos.x; arr[o + 13] = b.pos.y; arr[o + 14] = b.pos.z; arr[o + 15] = 1;
      const f = (b.e.status === 'crit' ? 0.75 + 0.35 * Math.sin(t * 5) : 1) * this.dimOf(i) * (1 + 0.35 * b.think);
      const co = b.inst * 3;
      carr[co] = (b.color.r + b.flashColor.r * b.flash) * f;
      carr[co + 1] = (b.color.g + b.flashColor.g * b.flash) * f;
      carr[co + 2] = (b.color.b + b.flashColor.b * b.flash) * f;
      if (b.halo) {
        const d = this.dimOf(i);
        for (let h = 0; h < 2; h++) {
          const ring = b.halo[h];
          ring.position.copy(b.pos);
          ring.scale.setScalar(s * (1 + 0.05 * Math.sin(t * 0.9 + h) + 0.12 * b.think * (h ? 1 : 0.5)));
          const u = (ring.material as ShaderMaterial).uniforms;
          u.uSpin.value = (u.uSpin.value + dt * (h ? -1 : 1) * (0.05 + 0.35 * b.think)) % 1;
          u.uThink.value = b.think;
          u.uDim.value = d * (b.e.status === 'down' ? 0.2 : 1);
        }
      }
    }
    this.planets.instanceMatrix.needsUpdate = true;
    this.moons.instanceMatrix.needsUpdate = true;
    this.planets.instanceColor!.needsUpdate = true;
    this.moons.instanceColor!.needsUpdate = true;

    // Galaxy cores breathe with host CPU. During a spotlight inside a galaxy, its own dust calms down too.
    for (const g of this.galaxies) {
      const cpu = this.bodies[g.body].e.metrics?.cpu ?? 0.2;
      const base = g.mat.userData.bright ?? 1;
      const f = sp < 0 ? 0 : focus;
      // Close-ups on small bodies dim their own galaxy's dust hard: the subject, not the haze, is the story.
      const own = sp === sh ? 1 : 1 - (B[sp].size < 0.45 ? 0.8 : 0.62) * f;
      g.mat.uniforms.uBright.value = base * (g.body === sh ? own : 1 - 0.65 * f);
      g.mat.uniforms.uCore.value = 0.85 + cpu * 0.9 + Math.sin(t * (0.8 + cpu * 2.5)) * 0.18 * (0.3 + cpu);
    }
    const coreCpu = B[0].e.metrics?.cpu ?? 0.2;
    this.sun.scale.setScalar(1 + Math.sin(t * 1.3) * 0.03 * (1 + coreCpu));
    const cu = (this.corona.material as ShaderMaterial).uniforms;
    cu.uBright.value = this.dimOf(0) * (B[0].e.status === 'down' ? 0.3 : 1);
    cu.uPulse.value = 0.5 + 0.5 * Math.sin(t * (0.5 + coreCpu));
    this.updateTrails();
    this.edgeMat.uniforms.uDim.value = 1 - 0.6 * this.focus;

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
      let cc = b.color;
      switch (b.kind) {
        case 'core':
          size = 4.2;
          inten = 0.28;
          cc = WARM;
          break;
        case 'host': {
          const m = b.e.metrics;
          const cpu = m?.cpu ?? 0.2;
          size = this.galaxies[b.galaxy].radius * (0.3 + 0.07 * Math.sin(t * (0.8 + cpu * 2.5)) * (0.3 + cpu));
          inten = 0.22 * b.glow;
          cc = tmpCol.copy(WARM);
          if (m?.temp != null) cc.lerp(m.temp > 50 ? HOT : COOL, clamp(Math.abs(m.temp - 50) / 30, 0, 1) * 0.5);
          if (b.e.status !== 'ok') cc.lerp(b.color, 0.8);
          break;
        }
        case 'client':
          size = 0.32;
          inten *= 0.5;
          break;
        case 'disk':
          size = 0.6;
          inten *= 0.7;
          break;
        case 'probe': {
          // Healthy probes are quiet beacons (a slow, faint blink); a failing one blinks fast and big.
          const bad = b.e.status === 'crit' || b.e.status === 'warn';
          const blink = Math.pow(Math.max(0, Math.sin(t * (bad ? 6 : 0.9) + b.phase)), bad ? 4 : 16);
          // Screen-relative in overview, body-relative in a close-up (no red flood when spotlit).
          size = Math.max(b.size * 3, (bad ? 6 : 3.5) * this.wpp) * (1 + (bad ? 1.8 : 0.6) * blink);
          inten *= bad ? 0.45 + 1.3 * blink : 0.32 + 0.45 * blink;
          if (!bad) cc = tmpCol.copy(b.color).lerp(PROBE_C, 0.7);
          break;
        }
        case 'agent':
          // Restrained glow; acting makes it swell and brighten, the rings and ripples do the rest.
          size = Math.max(b.size, 14 * this.wpp) * (2.6 + 0.25 * Math.sin(t * 1.1 + b.phase) + 2.4 * b.think);
          inten *= 0.34 + 0.55 * b.think;
          break;
        default:
          // Planets get a tighter, dimmer halo than moons: their own disc already carries the colour.
          size = b.size * (b.mesh === MESH_PLANET ? 2.5 : 3.2);
          inten *= b.mesh === MESH_PLANET ? 0.5 : 0.75;
      }
      const st = b.e.status;
      if (st === 'crit' && b.kind !== 'probe') {
        const pulse = 0.5 + 0.5 * Math.sin(t * 4);
        size *= 1.8 + 1.4 * pulse;
        inten *= 0.6 + 0.6 * pulse;
      } else if (st === 'warn') size *= 1.5;
      if (i === sp) size *= b.size < 0.3 ? 1.5 : 1.1;
      inten *= this.dimOf(i);
      size *= 1 + b.flash * 2.5;
      gc[k * 3] = (cc.r + b.flashColor.r * b.flash * 1.5) * inten;
      gc[k * 3 + 1] = (cc.g + b.flashColor.g * b.flash * 1.5) * inten;
      gc[k * 3 + 2] = (cc.b + b.flashColor.b * b.flash * 1.5) * inten;
      gs[k] = size;
    }
    // Two extra sun halos: a soft warm skirt (well inside the corona) and a tight white heart.
    const sunHalo = 1 + Math.sin(t * 0.9) * 0.05 * (1 + coreCpu);
    this.setGlow(k++, 0, 0, 0, 1.0, 0.6, 0.3, 7.5 * sunHalo, 0.1 * this.dimOf(0));
    this.setGlow(k++, 0, 0, 0, 1.0, 0.9, 0.76, 2.2, 0.36 * this.dimOf(0));
    // GPU: a second, cooler inner glow in the galaxy core, pulsing at its own pace with utilisation.
    for (const g of this.galaxies) {
      const hb = B[g.body];
      const gpu = hb.e.metrics?.gpu;
      // An idle GPU draws nothing: a tinted disc at 0 % reads as a big flat blob.
      if (gpu == null || gpu < 0.03 || hb.e.status === 'down') {
        gs[k++] = 0;
        continue;
      }
      const pulse = 0.5 + 0.5 * Math.sin(t * (0.6 + gpu * 2.2) + 1.7);
      const inten = 0.28 * gpu * (0.55 + 0.45 * pulse) * this.dimOf(g.body);
      this.setGlow(k++, hb.pos.x, hb.pos.y, hb.pos.z, GPU_C.r, GPU_C.g, GPU_C.b, g.radius * (0.08 + 0.08 * gpu + 0.02 * pulse), inten);
    }

    // Edges: curved light paths + packets.
    const lp = this.linePos;
    for (let e = 0; e < this.edges.length; e++) {
      const ed = this.edges[e];
      const a = B[ed.a].pos;
      const b = B[ed.b].pos;
      ctrl(a, b, tmpC);
      // The curve is evaluated inline, once per point (each shared by two segments), with no calls taking doubles:
      // a double passed to a function that V8 does not inline is boxed on the heap, and this runs thousands of
      // times a frame.
      const segs = this.q.edgeSegs;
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
          lp[o] = x; lp[o + 1] = y; lp[o + 2] = z;
        }
        if (sgi < segs) {
          const o = base + sgi * 6;
          lp[o] = x; lp[o + 1] = y; lp[o + 2] = z;
        }
      }
    }
    (this.lineGeo.getAttribute('position') as BufferAttribute).needsUpdate = true;
    const edgeDim = 1 - 0.5 * this.focus;
    for (let p = 0; p < this.q.packets; p++, k++) {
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
      this.setGlow(k, tmpA.x, tmpA.y, tmpA.z, c.r, c.g, c.b, Math.max(0.3, 4 * this.wpp), 0.75 * f * edgeDim);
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
            if (c.fx === 'nova') {
              tb.nova = 1;
              tb.novaColor.copy(c.color);
              tb.flashColor.copy(NOVA_HOT);
            } else if (c.fx === 'deploy') tb.deploy = 1;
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
    // Beams: a thread of light that draws behind the comet head, holds, then fades.
    for (let bi = 0; bi < BEAMS; bi++) {
      const bm = this.beams[bi];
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
      const sz = Math.max(0.1, 12 * this.wpp);
      for (let j = 0; j < BEAM_PTS; j++, k++) {
        const u = j / (BEAM_PTS - 1);
        if (u > head) {
          gs[k] = 0;
          continue;
        }
        bez(a, tmpD, b, u, tmpA);
        const shimmer = 0.65 + 0.35 * Math.sin(u * 46 - bm.age * 9);
        const ends = Math.min(1, u * 8, (1 - u) * 8 + 0.4);
        this.setGlow(k, tmpA.x, tmpA.y, tmpA.z, bm.color.r, bm.color.g, bm.color.b, sz * (0.8 + 0.4 * shimmer), 0.95 * env * shimmer * ends);
      }
    }
    // Downloads: packets pouring from the internet gateway into each downloading body.
    const gw = this.gateway;
    for (let p = 0; p < this.q.downloads; p++, k++) {
      const bi = this.dlBody[p];
      if (bi < 0) {
        gs[k] = 0;
        continue;
      }
      const b = B[bi].pos;
      const u = (this.dlPhase[p] + t * this.dlSpeed[p]) % 1;
      tmpC.addVectors(gw, b).multiplyScalar(0.5).addScaledVector(UP, gw.distanceTo(b) * 0.08);
      bez(gw, tmpC, b, u, tmpA);
      const spread = Math.sin(u * Math.PI) * 1.6;
      tmpA.x += this.dlOff[p * 3] * spread;
      tmpA.y += this.dlOff[p * 3 + 1] * spread;
      tmpA.z += this.dlOff[p * 3 + 2] * spread;
      const f = Math.min(1, u * 10) * Math.min(1, (1 - u) * 12) * this.dimOf(bi);
      this.setGlow(k, tmpA.x, tmpA.y, tmpA.z, DL_C.r, DL_C.g, DL_C.b, 0.22 + 0.3 * (1 - u), 0.75 * f);
    }
    // DNS sparks: emitted at a rate proportional to qps (log), blocked share tinted red.
    for (const bi of this.sparkers) {
      const b = B[bi];
      b.sparkAcc += dt * clamp(1.5 + 4 * Math.log10(1 + b.qps), 0, 22);
      while (b.sparkAcc >= 1) {
        b.sparkAcc -= 1;
        const s = this.spCur;
        this.spCur = (this.spCur + 1) % MAX_SPARKS;
        this.spBody[s] = bi;
        this.spAge[s] = 0;
        const z = Math.random() * 2 - 1;
        const th = Math.random() * TAU;
        const q = Math.sqrt(1 - z * z);
        this.spDir[s * 3] = Math.cos(th) * q;
        this.spDir[s * 3 + 1] = z;
        this.spDir[s * 3 + 2] = Math.sin(th) * q;
        this.spRed[s] = Math.random() < b.blocked ? 1 : 0;
      }
    }
    for (let s = 0; s < MAX_SPARKS; s++, k++) {
      const bi = this.spBody[s];
      if (bi < 0 || bi >= B.length) {
        gs[k] = 0;
        continue;
      }
      const age = (this.spAge[s] += dt);
      if (age >= SPARK_LIFE) {
        this.spBody[s] = -1;
        gs[k] = 0;
        continue;
      }
      const b = B[bi];
      const u = age / SPARK_LIFE;
      const dist = b.size * (1.3 + 5 * (1 - (1 - u) * (1 - u)));
      const c = this.spRed[s] ? STATUS.crit : SPARK_C;
      this.setGlow(
        k,
        b.pos.x + this.spDir[s * 3] * dist,
        b.pos.y + this.spDir[s * 3 + 1] * dist,
        b.pos.z + this.spDir[s * 3 + 2] * dist,
        c.r, c.g, c.b,
        Math.max(0.16, b.size * 0.7) * (0.6 + 0.4 * (1 - u)) * (this.spRed[s] ? 1.7 : 1),
        (this.spRed[s] ? 2.6 : 1.1) * (1 - u) * Math.min(1, u * 8) * this.dimOf(bi),
      );
    }
    // The internet gateway: a small bright eye with a wide faint halo.
    const gsz = this.gwSize;
    const breathe = 0.85 + 0.15 * Math.sin(t * 0.8);
    this.setGlow(k++, gw.x, gw.y, gw.z, 0.75, 0.9, 1, gsz * 0.3, 0.6 * breathe);
    this.setGlow(k++, gw.x, gw.y, gw.z, 0.45, 0.55, 1, gsz * 1.8, 0.1 * breathe);
    for (const n of GLOW_ATTRS) (this.glowGeo.getAttribute(n) as BufferAttribute).needsUpdate = true;

    this.updateRipples(t);
  }

  private updateRipples(t: number): void {
    const B = this.bodies;
    this.nRip = 0;
    // Streams: slowly expanding concentric rings, one per stream (max 4).
    for (const bi of this.streamers) {
      const b = B[bi];
      const n = b.streams;
      const col = tmpCol.copy(b.color).lerp(WHITE, 0.35);
      for (let j = 0; j < n; j++) {
        const ph = (t * 0.16 + j / n + b.phase) % 1;
        this.put(b.pos, col, b.size * 2 * (1.5 + 4.5 * ph), 0.05, 0.55 * Math.pow(1 - ph, 1.4) * Math.min(1, ph * 6) * this.dimOf(bi));
      }
    }
    // GPU: a thin cool ring breathing around the galaxy bulge, only while the GPU is actually working.
    for (const g of this.galaxies) {
      const hb = B[g.body];
      const gpu = hb.e.metrics?.gpu;
      if (gpu == null || gpu < 0.03 || hb.e.status === 'down') continue;
      const pulse = 0.5 + 0.5 * Math.sin(t * (0.6 + gpu * 2.2) + 1.7);
      this.put(hb.pos, GPU_C, g.radius * (0.36 + 0.1 * pulse), 0.035, 0.35 * gpu * (0.6 + 0.4 * pulse) * this.dimOf(g.body));
    }
    // Agents: a slow sonar breath while idle (always alive), a burst of fast rings right after acting.
    for (const bi of this.agents) {
      const b = B[bi];
      const d = this.dimOf(bi);
      const bs = Math.max(b.size, 14 * this.wpp);
      const breath = (t * 0.16 + b.phase) % 1;
      this.put(b.pos, AGENT_C, bs * 2 * (2.4 + 3.2 * breath), 0.025, 0.32 * (1 - breath) * Math.min(1, breath * 5) * d);
      if (b.think > 0) {
        for (let j = 0; j < 3; j++) {
          const ph = clamp((1 - b.think) * 2.6 - j * 0.28, 0, 1);
          if (ph <= 0 || ph >= 1) continue;
          this.put(b.pos, AGENT_C, bs * 2 * (1.4 + 6 * ph), 0.03, 1.5 * (1 - ph) * d);
        }
      }
    }
    // Impact: a body hit by an event (beam / comet arrival) rings once in the event's colour.
    for (let i = 1; i < B.length; i++) {
      const b = B[i];
      if (b.flash <= 0.02) continue;
      const ph = 1 - b.flash;
      const base = Math.max(b.size, 6 * this.wpp);
      this.put(b.pos, b.flashColor, base * 2 * (1.5 + 5 * ph), 0.06, 1.0 * b.flash * b.flash * this.dimOf(i));
    }
    // Supernova: a white-hot flash disc, then three shock rings expanding far past the body (white first, then the
    // event's colour). Sized from the screen, so it reads the same on a 960 px pane and a 4K wall.
    for (let i = 1; i < B.length; i++) {
      const b = B[i];
      if (b.nova <= 0) continue;
      const ph = 1 - b.nova;
      const base = Math.max(b.size, 16 * this.wpp);
      const d = this.dimOf(i);
      this.put(b.pos, NOVA_HOT, base * 2 * (2.5 + 5 * ph), 0.55, 3.2 * Math.pow(b.nova, 1.5) * d);
      for (let j = 0; j < 3; j++) {
        const p = clamp(ph * 1.5 - j * 0.2, 0, 1);
        if (p <= 0 || p >= 1) continue;
        this.put(b.pos, j === 0 ? NOVA_HOT : b.novaColor, base * 2 * (1.5 + 24 * p), 0.1 * (1 - 0.6 * p), 3.6 * Math.pow(1 - p, 1.3) * d);
      }
    }
    // Deploy: two quick gold rings on landing, then a faint halo that settles.
    for (let i = 1; i < B.length; i++) {
      const b = B[i];
      if (b.deploy <= 0) continue;
      const ph = 1 - b.deploy;
      const base = Math.max(b.size, 10 * this.wpp);
      const d = this.dimOf(i);
      for (let j = 0; j < 2; j++) {
        const p = clamp(ph * 1.3 - j * 0.25, 0, 1);
        if (p <= 0 || p >= 1) continue;
        this.put(b.pos, DEPLOY_C, base * 2 * (1.2 + 11 * p), 0.07, 2.6 * Math.pow(1 - p, 1.3) * d);
      }
      this.put(b.pos, DEPLOY_C, base * 3.2, 0.3, 0.9 * b.deploy * b.deploy * d);
    }
    // Probes: only a failing probe pings (fast, red); healthy ones stay quiet beacons.
    for (const bi of this.probes) {
      const b = B[bi];
      const st = b.e.status;
      if (st !== 'crit' && st !== 'warn') continue;
      const crit = st === 'crit';
      const ph = (((t * (crit ? 6 : 3) + b.phase - Math.PI / 2) / TAU) % 1 + 1) % 1;
      const base = Math.max(b.size, 5 * this.wpp);
      this.put(b.pos, crit ? STATUS.crit : STATUS.warn, base * (2 + 6 * ph), 0.08, (crit ? 1.2 : 0.7) * Math.pow(1 - ph, 2) * this.dimOf(bi));
    }
    // Gateway: rings drifting outwards, like something arriving from far away.
    for (let j = 0; j < 3; j++) {
      const ph = (t * 0.09 + j / 3) % 1;
      this.put(this.gateway, DL_C, this.gwSize * (0.5 + 2.4 * ph), 0.03, 0.15 * Math.pow(1 - ph, 1.5) * Math.min(1, ph * 5));
    }
    const r = this.nRip;
    for (let i = r; i < MAX_RIPPLES; i++) this.ripSize[i] = 0;
    this.ripGeo.setDrawRange(0, r);
    for (const n of RIP_ATTRS) (this.ripGeo.getAttribute(n) as BufferAttribute).needsUpdate = true;
  }

  private nRip = 0;
  private put(x: Vector3, col: Color, size: number, w: number, inten: number): void {
    const r = this.nRip;
    if (r >= MAX_RIPPLES || inten <= 0.002) return;
    const o = r * 3;
    this.ripPos[o] = x.x;
    this.ripPos[o + 1] = x.y;
    this.ripPos[o + 2] = x.z;
    this.ripCol[o] = col.r * inten;
    this.ripCol[o + 1] = col.g * inten;
    this.ripCol[o + 2] = col.b * inten;
    this.ripSize[r] = size;
    this.ripW[r] = w;
    this.nRip = r + 1;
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

  /**
   * Spotlight focus: the subject and its children stay lit, its parent steps back a little, and the rest
   * of the sky dims hard, so a small moon is not drowned by a big sibling.
   */
  private dimOf(i: number): number {
    const sp = this.spotlit;
    if (this.focus <= 0 || sp < 0) return 1;
    const B = this.bodies;
    if (i === sp || B[i].parent === sp || (this.spotHost === sp && this.hostOf(i) === sp)) return 1;
    // Small subjects (moons, probes) need the neighbourhood much quieter than a planet or galaxy does.
    const k = B[sp].size < 0.45 && B[sp].kind !== 'agent' ? 0.86 : 0.72;
    return 1 - k * this.focus;
  }

  /** Index of the host (galaxy) body this body lives in, or -1. */
  hostOf(i: number): number {
    for (let d = 0; i >= 0 && d < 8; d++) {
      if (this.bodies[i].kind === 'host') return i;
      i = this.bodies[i].parent;
    }
    return -1;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.group.removeFromParent();
  }
}

const GLOW_ATTRS = ['position', 'color', 'size'];
const RIP_ATTRS = ['position', 'color', 'size', 'aW'];
const KNOWN = new Set(['core', 'host', 'stack', 'service', 'device', 'client', 'disk', 'agent', 'probe']);
const OWN_GROUP = new Set(['disk', 'client', 'device', 'probe', 'agent']);

/** Sibling group for rank/count: kinds laid out by their own rule are ranked among themselves. */
function group(kind: string): string {
  return OWN_GROUP.has(kind) ? kind : 'o';
}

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