// Builds the cosmic layout from the entity graph (see the mapping table in AGENTS.md) and animates it.
// Geometry is (re)built only when the topology changes (links: when other pairs are linked); per frame we only write into preallocated
// typed arrays (instance matrices, glow sprites, edge packets, comets), so steady state allocates nothing.
// The work lives in scene/universe/*: this class owns the state and calls those modules in a fixed order.
import { BufferGeometry, Group, type InstancedMesh, type Mesh, Vector3 } from 'three';
import type { ShaderMaterial } from 'three';
import type { Fx, LabEvent } from '@labsky/model';
import type { Store } from '../state.ts';
import { AGENT_C, DEPLOY_C, MAX_METEORS, MAX_RIPPLES, MAX_SPARKS, NEUTRAL, TAIL, agentTint } from './palette.ts';
import { agentHue } from './palette-hex.ts';
import { STATUS } from './util.ts';
import type { Beam, Body, Comet, EdgeRec, Galaxy, Pkt, Quality, UniverseState } from './universe/types.ts';
import { hostOf } from './universe/focus.ts';
import { stepBodies } from './universe/orbits.ts';
import { updateGalaxyUniforms, writeInstances } from './universe/instances.ts';
import { flushGlow, writeBodyGlow, writeGateway, writeSunAndGpuGlow } from './universe/glow.ts';
import { updateTrails } from './universe/trails.ts';
import { updateLinks, writePackets } from './universe/links.ts';
import { halfLifeFromSearch, loadEmbers, stepEmbers, touchBody } from './universe/afterglow.ts';
import { heatBody, stepActivityFrame } from './universe/activity.ts';
import { launch, spawnAmbient, writeComets } from './universe/comets.ts';
import { moonEvent, toolCode } from './universe/pulses.ts';
import { beam, writeBeams } from './universe/beams.ts';
import { writeDownloads } from './universe/downloads.ts';
import { emitSparks, writeSparks } from './universe/sparks.ts';
import { emitMeteors, writeMeteors } from './universe/meteors.ts';
import { updateRipples } from './universe/ripples.ts';
import { refreshUniverse } from './universe/refresh.ts';
import { fadeFromSearch, noteTool } from './universe/constellation.ts';
import { makeConstState, stepConstellations } from './universe/constellation-draw.ts';

export type { Body, Quality };
import { buildUniverse } from './universe/layout.ts';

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
  activity = 0;
  pulse = 0;
  emberHl = halfLifeFromSearch(typeof location === 'undefined' ? '' : location.search);
  emberDirty = false;
  emberIdle = 0;
  cn: UniverseState['cn'];
  linkOf = new Map<number, EdgeRec>();
  pktRng!: () => number;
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
  mtBody = new Int16Array(MAX_METEORS).fill(-1);
  mtAge = new Float32Array(MAX_METEORS);
  mtDur = new Float32Array(MAX_METEORS).fill(1);
  mtEnd = new Float32Array(MAX_METEORS);
  mtOff = new Float32Array(MAX_METEORS * 3);
  mtCur = 0;
  dlList: number[] = [];
  /** Bodies currently in crit (refreshed on data changes, read every frame by the autopilot). */
  crits: number[] = [];
  nRip = 0;
  focus = 0;
  spotHost = -1;

  constructor(store: Store, q: Quality) {
    this.store = store;
    this.q = q;
    this.cn = makeConstState(store, fadeFromSearch(typeof location === 'undefined' ? '' : location.search));
    this.dlBody = new Int16Array(q.downloads).fill(-1);
    this.dlPhase = new Float32Array(q.downloads);
    this.dlSpeed = new Float32Array(q.downloads);
    this.dlOff = new Float32Array(q.downloads * 3);
    buildUniverse(this, q);
    loadEmbers(this, Date.now());
  }

  // ---------------------------------------------------------------- build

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
    if (from !== undefined && this.bodies[from].kind === 'agent') {
      this.bodies[from].think = 1;
      noteTool(this.cn.tr, this.bodies[from].id, ev.tool); // run constellations: only tool-tagged agent events count
    }
    if (to === undefined) return from !== undefined && this.bodies[from].kind === 'agent';
    if (from === undefined || from === to) from = from === to && to !== 0 ? this.bodies[to].parent : 0;
    if (from < 0) from = 0;
    const agent = this.bodies[from].kind === 'agent';
    // A crit event that points at a body is a supernova unless the source asked for something else.
    const fx: Fx | undefined = ev.fx ?? (ev.level === 'crit' ? 'nova' : undefined);
    // Severity colours only for real severity; agent actions wear the agent's accent; the rest is neutral light.
    const col =
      fx === 'deploy' && ev.level !== 'crit'
        ? DEPLOY_C
        : ev.level === 'crit'
          ? STATUS.crit
          : ev.level === 'warn'
            ? STATUS.warn
            : agent
              ? // The source's own agent stays lavender; a subagent wears the hue its log name has.
                this.bodies[from].e.label === ev.source
                ? AGENT_C
                : agentTint(agentHue(this.bodies[from].e.label))
              : NEUTRAL;
    this.pulse = Math.max(this.pulse, agent ? 1 : 0.6);
    moonEvent(this, from, to);
    heatBody(this, from, this.hostOf(from));
    heatBody(this, to, this.hostOf(to));
    if (agent) touchBody(this, to, this.hostOf(to)); // only agent work leaves an afterglow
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
    if (c && (agent || ev.level !== 'info' || fx === 'deploy')) beam(this, from, to, col, c, toolCode(ev.tool));
    return true;
  }

  /** A light thread that draws itself behind the comet head, lingers, then fades. */

  refresh(): void {
    refreshUniverse(this);
  }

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
    stepActivityFrame(this, dt);
    stepEmbers(this, dt);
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
    emitMeteors(this, dt);
    k = writeMeteors(this, dt, k);
    writeGateway(this, t, k);
    stepConstellations(this, dt); // after everything else: its slots live past the gateway's, in grown buffers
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
