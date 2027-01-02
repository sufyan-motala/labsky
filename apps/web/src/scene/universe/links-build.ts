// Network links: which pairs are linked, the packets on each link, and the line attributes. Laid out with the universe,
// then kept up with the live traffic by refreshLinks (on every delta, not per frame).
import { BufferAttribute, Color, DynamicDrawUsage, LineSegments } from 'three';
import type { EdgeRec, UniverseState } from './types.ts';
import { settle } from './orbits.ts';
import { LINK_C, TETHER_C } from '../palette.ts';
import { clamp, rng } from '../util.ts';
import { U, edgeMaterial, wholeCycles } from '../materials.ts';
import { MAX_EDGES } from './tuning.ts';

const FLOW_C = new Color('#b39bff');

/** The links the store asks for right now, in parallel lists reused by every call (a refresh runs on every delta). */
const want = {
  n: 0,
  seen: new Set<number>(),
  a: [] as number[],
  b: [] as number[],
  rate: [] as number[],
  color: [] as Color[],
};

/** One number per pair of bodies, whichever way round. */
const pairKey = (uni: UniverseState, a: number, b: number): number =>
  Math.min(a, b) * uni.bodies.length + Math.max(a, b);

function wantLink(uni: UniverseState, a: number | undefined, b: number | undefined, rate: number, color: Color): void {
  if (a === undefined || b === undefined || a === b || want.n >= MAX_EDGES) return;
  const k = pairKey(uni, a, b);
  if (want.seen.has(k)) return;
  want.seen.add(k);
  want.a[want.n] = a;
  want.b[want.n] = b;
  want.rate[want.n] = rate;
  want.color[want.n] = color;
  want.n++;
}

/** Fills `want`. One link per pair: reported edges first, then the implicit core -> host / device uplinks they don't cover. */
function collectLinks(uni: UniverseState): void {
  want.n = 0;
  want.seen.clear();
  for (const e of uni.store.edges) {
    if (want.n >= MAX_EDGES) return;
    const a = uni.byId.get(e.from);
    const b = uni.byId.get(e.to);
    if (a === undefined || b === undefined) continue;
    if (uni.bodies[a].kind === 'client' || uni.bodies[b].kind === 'client') continue;
    wantLink(uni, a, b, e.rate != null ? e.rate : -1, e.kind === 'flow' ? FLOW_C : LINK_C);
  }
  for (const g of uni.galaxies) wantLink(uni, 0, g.body, -1, LINK_C);
  for (let i = 0; i < uni.bodies.length; i++) if (uni.bodies[i].kind === 'device') wantLink(uni, 0, i, -1, LINK_C);
  for (let i = 0; i + 1 < uni.tethers.length; i += 2)
    wantLink(uni, uni.byId.get(uni.tethers[i]), uni.byId.get(uni.tethers[i + 1]), 0, TETHER_C);
}

/** The existing link `want[i]` asks for, if it is drawn the same way. */
function drawn(uni: UniverseState, i: number): EdgeRec | undefined {
  const ed = uni.linkOf.get(pairKey(uni, want.a[i], want.b[i]));
  return ed && ed.a === want.a[i] && ed.b === want.b[i] && ed.color === want.color[i] ? ed : undefined;
}

/** (log) throughput of a link; one without a rate of its own shows the net traffic (rx + tx) of the body it leads to. */
function linkLoad(uni: UniverseState, ed: EdgeRec): number {
  const m = uni.bodies[ed.b].e.metrics;
  const rate = ed.rate >= 0 ? ed.rate : m ? (m.rx || 0) + (m.tx || 0) : 0;
  // No logarithm of a negative reading: the dash phase builds on its last value, so one NaN would stay.
  return Math.log10(1 + Math.max(rate, 0) / 1000);
}

/** Packets proportional to (log) rate. */
const packetsFor = (load: number): number => clamp(3 + 3 * load, 3, 16);

/** Dash speed grows with (log) throughput: an idle link crawls, a busy one streams. Exact in the GPU's 32 bits. */
const speedFor = (load: number): number => wholeCycles(0.4 + 0.5 * clamp(load, 0, 4));

/** Spreads the fixed packet pool over the links. A link keeps the packets it had, so none of them jumps. */
function dealPackets(uni: UniverseState): void {
  uni.pkts = [];
  const r = uni.pktRng;
  for (let i = 0; i < uni.edges.length; i++) {
    const { own, packets } = uni.edges[i];
    for (let k = 0; k < packets && uni.pkts.length < uni.q.packets; k++) {
      if (k === own.length) own.push({ edge: i, phase: r(), speed: 0.12 + r() * 0.12, rev: r() < 0.4 });
      own[k].edge = i;
      uni.pkts.push(own[k]);
    }
  }
}

/** Writes a link's dash speed, count and phase to all its vertices. */
function writeDashes(uni: UniverseState, spd: Float32Array, i: number): void {
  const ed = uni.edges[i];
  const n = uni.q.edgeSegs * 2;
  for (let o = i * n * 3, end = o + n * 3; o < end; o += 3) {
    spd[o] = ed.speed;
    spd[o + 1] = ed.dashes;
    spd[o + 2] = ed.dash;
  }
}

/** Takes over the links in `want` and lays out their packets and buffers; a link that was already drawn carries on. */
function layLinks(uni: UniverseState): void {
  const edges: EdgeRec[] = [];
  for (let i = 0; i < want.n; i++) {
    let ed = drawn(uni, i);
    if (ed) ed.rate = want.rate[i];
    else {
      const a = want.a[i];
      const b = want.b[i];
      // Dash length is fixed in world units (~1.6), so short and long links share one rhythm.
      const dashes = Math.max(3, Math.round(uni.bodies[a].pos.distanceTo(uni.bodies[b].pos) / 1.6));
      ed = {
        a,
        b,
        rate: want.rate[i],
        color: want.color[i],
        heat: 0,
        warp: 0,
        speed: 0,
        dashes,
        dash: 0,
        packets: 0,
        own: [],
      };
      const load = linkLoad(uni, ed);
      ed.speed = speedFor(load);
      ed.packets = Math.round(packetsFor(load));
    }
    edges.push(ed);
  }
  uni.edges = edges;
  uni.linkOf.clear();
  for (const ed of edges) uni.linkOf.set(pairKey(uni, ed.a, ed.b), ed);
  dealPackets(uni);

  const segs = uni.q.edgeSegs;
  const nv = Math.max(1, edges.length * segs * 2);
  uni.linePos = new Float32Array(nv * 3);
  const lc = new Float32Array(nv * 3);
  const lu = new Float32Array(nv);
  const ls = new Float32Array(nv * 3);
  for (let i = 0; i < edges.length; i++) {
    const c = edges[i].color;
    for (let k = 0; k < segs * 2; k++) {
      const t = Math.floor((k + 1) / 2) / segs;
      const o = i * segs * 2 + k;
      // Fade at both ends: links read as light paths leaving and arriving, not wires.
      const f = 0.7 * Math.min(1, t * 6, (1 - t) * 6);
      lc[o * 3] = c.r * f;
      lc[o * 3 + 1] = c.g * f;
      lc[o * 3 + 2] = c.b * f;
      lu[o] = t;
    }
    writeDashes(uni, ls, i);
  }
  uni.lineGeo.dispose(); // frees the GPU buffers of the attributes replaced here; three uploads the new ones
  uni.lineGeo.setAttribute('position', new BufferAttribute(uni.linePos, 3).setUsage(DynamicDrawUsage));
  uni.lineGeo.setAttribute('color', new BufferAttribute(lc, 3));
  uni.lineGeo.setAttribute('aU', new BufferAttribute(lu, 1));
  uni.lineGeo.setAttribute('aSpd', new BufferAttribute(ls, 3));
}

/** Brings packet counts and dash speeds up to the current traffic; writes only the links whose value changed. */
function retune(uni: UniverseState): void {
  const spd = uni.lineGeo.getAttribute('aSpd') as BufferAttribute;
  let deal = false;
  for (let i = 0; i < uni.edges.length; i++) {
    const ed = uni.edges[i];
    const load = linkLoad(uni, ed);
    const n = packetsFor(load);
    // Three quarters of a packet, not half: a rate hovering at the rounding point must not make one blink.
    if (Math.abs(n - ed.packets) > 0.75) {
      ed.packets = Math.round(n);
      deal = true;
    }
    const speed = speedFor(load);
    if (speed === ed.speed) continue;
    // The shader draws the dashes at `dash - uTime * speed`: move `dash` so they go on from where they are now.
    const d = ed.dash + U.uTime.value * (speed - ed.speed);
    ed.dash = d - Math.floor(d);
    ed.speed = speed;
    writeDashes(uni, spd.array as Float32Array, i);
    spd.needsUpdate = true;
  }
  if (deal) dealPackets(uni);
}

/** Follows the store's edges and the bodies' traffic: in place, or with new buffers when other pairs are linked. */
export function refreshLinks(uni: UniverseState): void {
  collectLinks(uni);
  let same = want.n === uni.edges.length;
  for (let i = 0; same && i < want.n; i++) {
    const ed = drawn(uni, i);
    if (ed) ed.rate = want.rate[i];
    else same = false;
  }
  if (!same) layLinks(uni);
  retune(uni);
}

/** A carried link keeps its dash count unless the new layout asks for one this much larger or smaller (3 and 4, the shortest, count as the same). */
const SAME_RHYTHM = 1.34;

/**
 * Continue the links of `old` in the freshly built `uni`: their packets, dashes and surge go on from where they were, so
 * the traffic does not jump whenever a client or a container comes or goes.
 */
export function carryLinks(uni: UniverseState, old: UniverseState): void {
  // The core is matched by place, as its id changes when a real one replaces the virtual one; so no other body may
  // match the old core (0), or two links would share its packets.
  const was = (i: number): number => (i === 0 ? 0 : old.byId.get(uni.bodies[i].id) || -1);
  const spd = uni.lineGeo.getAttribute('aSpd') as BufferAttribute;
  uni.pktRng = old.pktRng; // starting over would give new links the packets that others already have
  for (let i = 0; i < uni.edges.length; i++) {
    const ed = uni.edges[i];
    const a = was(ed.a);
    const b = was(ed.b);
    const o = a < 0 || b < 0 ? undefined : old.linkOf.get(pairKey(old, a, b));
    if (o && o.a === a && o.b === b && o.color === ed.color) {
      const { heat, warp, speed, dash, packets, own } = o;
      Object.assign(ed, { heat, warp, speed, dash, packets, own });
      if (Math.max(ed.dashes / o.dashes, o.dashes / ed.dashes) < SAME_RHYTHM) ed.dashes = o.dashes;
      writeDashes(uni, spd.array as Float32Array, i);
    } else ed.own = []; // drawn again from the carried source
  }
  spd.needsUpdate = true;
  dealPackets(uni);
  retune(uni); // the traffic may have changed along with the topology
}

export function buildEdges(uni: UniverseState): void {
  // Initial positions (parents first), so link lengths are known before the first frame.
  settle(uni.bodies);
  uni.pktRng = rng(4242);
  collectLinks(uni);
  layLinks(uni);
  uni.edgeMat = edgeMaterial();
  const lines = new LineSegments(uni.lineGeo, uni.edgeMat);
  lines.frustumCulled = false;
  uni.group.add(lines);
  uni.disposables.push(uni.lineGeo, uni.edgeMat);
}
