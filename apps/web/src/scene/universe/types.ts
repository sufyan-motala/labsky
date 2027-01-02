// Shared shapes of the universe: bodies, pools, and the state object the per-concern modules operate on.
import type { BufferAttribute, BufferGeometry, Color, InstancedMesh, Mesh, Points, Vector3 } from 'three';
import type { ShaderMaterial } from 'three';
import type { Entity, Fx, Kind } from '@labsky/model';
import type { Store } from '../../state.ts';
import type { ConstState } from './constellation-draw.ts';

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
  /** Core and hosts: how far the cpu and gpu breathing have got (radians). Their pace follows live load, see orbits.ts. */
  breath: number;
  gpuBreath: number;
  busy: number; // 0..1 activity, for spotlight picking and orbit speed
  fixed: boolean; // absolute-time orbit (disks: must stay in phase with the belt shader)
  tint: number; // galaxy palette index (hosts)
  halo?: Mesh[]; // agent rings
  think: number; // agent: 1 right after it acted, decays
  ember: number; // afterglow: 0..1 warmth left by recent agent work, decays over hours
  lift0: number;
  ang: number; // current orbit angle (orbit trails read it)
  // Optional metrics, cached on refresh (0 = absent).
  streams: number;
  dl: number;
  qps: number;
  blocked: number;
  sparkAcc: number;
  meteorAcc: number;
  /** Subagent moon state [split, target] (pulses.ts), set lazily on agent bodies whose parent is an agent. */
  moon?: Float64Array;
}

export interface Galaxy {
  body: number;
  radius: number;
  spin: number;
  points: Points;
  mat: ShaderMaterial;
  colors: BufferAttribute;
  belt: BeltSeg[];
}

export interface Beam {
  on: boolean;
  from: number;
  to: number;
  age: number;
  travel: number;
  dur: number;
  color: Color;
  lift: Vector3;
  /** Tool class code (pulses.ts): 0 = untagged, no pulse. */
  tool: number;
}

export interface Comet {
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

export interface Pkt {
  edge: number;
  phase: number;
  speed: number;
  rev: boolean;
}

export interface EdgeRec {
  a: number;
  b: number;
  rate: number;
  color: Color;
  /** 1 right after an event touched this link, decays; makes its packets surge. */
  heat: number;
  /** Extra packet travel (in link lengths / packet speed) accumulated while hot, so speeding up never jumps a packet. */
  warp: number;
  /** Dashes per second, dashes along the link, and the offset (0..1 dash) that keeps them in place when the speed changes. */
  speed: number;
  dashes: number;
  dash: number;
  /** Packets the traffic asks for; `own` holds every one this link has had (max 16), the first `packets` are drawn. */
  packets: number;
  own: Pkt[];
}

/** One asteroid-belt arc: the dust points [start, start+count) of a galaxy, tinted by its disk body. */
export interface BeltSeg {
  disk: number;
  start: number;
  count: number;
  /** Fixed per-point brightness (0.35..0.85), seeded from the disk id. Float64: identical to the old per-refresh draw. */
  f: Float64Array;
  /** Last disk colour written to the buffer (-1 = never), so unchanged arcs are skipped. */
  lr: number;
  lg: number;
  lb: number;
}

/** Screen-facing ring pool (see ripples.ts). */
export interface RipplePool {
  ripPos: Float32Array;
  ripCol: Float32Array;
  ripSize: Float32Array;
  ripW: Float32Array;
  nRip: number;
}

/** DNS spark ring buffer (see sparks.ts). */
export interface SparkPool {
  spBody: Int16Array;
  spAge: Float32Array;
  spDir: Float32Array;
  spRed: Uint8Array;
  spCur: number;
}

/** Meteor pool (see meteors.ts): body -1 = free slot. */
export interface MeteorPool {
  mtBody: Int16Array;
  mtAge: Float32Array;
  mtDur: Float32Array;
  mtEnd: Float32Array; // fraction of the gateway -> body path where it burns up
  mtOff: Float32Array; // start offset around the gateway (xyz)
  mtCur: number;
}

/**
 * Everything the per-frame / build modules read and write. `Universe` implements it; the fields are public only
 * so the modules under scene/universe/ can use them (nothing outside scene/ should).
 */
export interface UniverseState extends RipplePool, SparkPool, MeteorPool {
  group: import('three').Group;
  store: Store;
  q: Quality;
  bodies: Body[];
  byId: Map<string, number>;
  galaxies: Galaxy[];
  extent: number;
  ringR: number;
  coreR: number;
  center: Vector3;
  agents: number[];
  gateway: Vector3;
  gwSize: number;
  wpp: number;
  crits: number[];
  // meshes
  planets: InstancedMesh;
  moons: InstancedMesh;
  sun: Mesh;
  corona: Mesh;
  // glow sprites (one shared Points: bodies, packets, comets, beams, downloads, sparks, meteors, gateway)
  glowGeo: BufferGeometry;
  glowPos: Float32Array;
  glowCol: Float32Array;
  glowSize: Float32Array;
  // links
  lineGeo: BufferGeometry;
  linePos: Float32Array;
  edgeMat: ShaderMaterial;
  edges: EdgeRec[];
  /** Smoothed 0..1 "the lab is busy" level (drives the core glow) and the decaying pulse any drawn event leaves. */
  activity: number;
  pulse: number;
  /** Afterglow: half-life in seconds (0 = off), unsaved-change flag and seconds since the last persistence write. */
  emberHl: number;
  emberDirty: boolean;
  emberIdle: number;
  /** The links by pair of bodies (links-build.ts), and the seeded source of new packets. */
  linkOf: Map<number, EdgeRec>;
  pktRng: () => number;
  pkts: Pkt[];
  tethers: string[];
  /** Run constellations (constellation.ts / constellation-draw.ts): tracker plus where their extra buffer slots start. */
  cn: ConstState;
  // orbit trails
  trailIdx: number[];
  trailGeo: BufferGeometry;
  trailPos: Float32Array;
  trailCol: Float32Array;
  // pools
  comets: Comet[];
  beams: Beam[];
  nextAmbient: number;
  ripGeo: BufferGeometry;
  // metric-driven emitters (rebuilt on refresh, read every frame)
  streamers: number[];
  sparkers: number[];
  probes: number[];
  dlList: number[];
  dlBody: Int16Array;
  dlPhase: Float32Array;
  dlSpeed: Float32Array;
  dlOff: Float32Array;
  // spotlight
  spotlit: number;
  spotHost: number;
  focus: number;
  // lifetime
  dustMats: ShaderMaterial[];
  dustGeos: BufferGeometry[];
  disposables: { dispose(): void }[];
}

/** What a quality tier changes in the universe's geometry. The default tier is the original (reference-kiosk baseline) cost. */
export interface Quality {
  dust: number; // 1 = full budget, 0.5 = half, >1 = denser galaxies (needs a rebuild)
  edgeSegs: number; // segments per network link curve
  trailSegs: number; // segments per orbit trail
  sun: [number, number]; // sun sphere width/height segments
  ring: number; // agent halo ring segments
  downloads: number; // MAX_DL: download packets from the gateway
  packets: number; // MAX_EDGE_PKTS: packets travelling on links
}
