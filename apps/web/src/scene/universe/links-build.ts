// Network links: which pairs are linked, the packet pool per link, and the static line attributes.
import { BufferAttribute, Color, DynamicDrawUsage, LineSegments } from 'three';
import type { Body, UniverseState } from './types.ts';
import { LINK_C, TETHER_C } from '../palette.ts';
import { clamp, rng } from '../util.ts';
import { edgeMaterial } from '../materials.ts';
import { MAX_EDGES } from './tuning.ts';

/** Net traffic (rx + tx) a body reports, for sizing its uplink's packet stream. */
function hostRate(B: Body[], i: number): number {
  const m = B[i].e.metrics;
  return m ? (m.rx || 0) + (m.tx || 0) : 0;
}

export function buildEdges(uni: UniverseState): void {
  const s = uni.store;
  uni.edges = [];
  // Initial positions (parents first), so link lengths are known before the first frame.
  for (const b of uni.bodies) {
    if (b.parent < 0) continue;
    const pp = uni.bodies[b.parent].pos;
    const c = Math.cos(b.theta) * b.r;
    const sn = Math.sin(b.theta) * b.r;
    b.pos.copy(pp).addScaledVector(b.ax, c).addScaledVector(b.bx, sn).addScaledVector(b.nx, b.lift);
  }
  // One link per pair: reported edges first, then the implicit core -> host / device uplinks they don't cover.
  const seen = new Set<string>();
  const add = (a: number | undefined, b: number | undefined, rate: number, color: Color) => {
    if (a === undefined || b === undefined || a === b || uni.edges.length >= MAX_EDGES) return;
    const k = a < b ? a + '|' + b : b + '|' + a;
    if (seen.has(k)) return;
    seen.add(k);
    uni.edges.push({ a, b, rate, color, heat: 0, warp: 0 });
  };
  const net = LINK_C;
  const flow = new Color('#b39bff');
  for (const e of s.edges) {
    const a = uni.byId.get(e.from);
    const b = uni.byId.get(e.to);
    if (a === undefined || b === undefined) continue;
    if (uni.bodies[a].kind === 'client' || uni.bodies[b].kind === 'client') continue;
    add(a, b, e.rate != null ? e.rate : -1, e.kind === 'flow' ? flow : net);
  }
  for (const g of uni.galaxies) add(0, g.body, -1, net);
  for (let i = 0; i < uni.bodies.length; i++) if (uni.bodies[i].kind === 'device') add(0, i, -1, net);
  for (let i = 0; i + 1 < uni.tethers.length; i += 2)
    add(uni.byId.get(uni.tethers[i]), uni.byId.get(uni.tethers[i + 1]), 0, TETHER_C);
  // Packets proportional to (log) rate within a fixed pool.
  uni.pkts = [];
  const r = rng(4242);
  for (let i = 0; i < uni.edges.length; i++) {
    const ed = uni.edges[i];
    const rate = ed.rate < 0 ? hostRate(uni.bodies, ed.b) : ed.rate;
    const n = Math.round(clamp(3 + 3 * Math.log10(1 + rate / 1000), 3, 16));
    for (let k = 0; k < n && uni.pkts.length < uni.q.packets; k++) {
      uni.pkts.push({ edge: i, phase: r(), speed: 0.12 + r() * 0.12, rev: r() < 0.4 });
    }
  }
  const nv = uni.edges.length * uni.q.edgeSegs * 2;
  uni.linePos = new Float32Array(Math.max(1, nv) * 3);
  uni.lineGeo.setAttribute('position', new BufferAttribute(uni.linePos, 3).setUsage(DynamicDrawUsage));
  const lc = new Float32Array(Math.max(1, nv) * 3);
  const lu = new Float32Array(Math.max(1, nv));
  const ls = new Float32Array(Math.max(1, nv) * 2);
  for (let i = 0; i < uni.edges.length; i++) {
    const ed = uni.edges[i];
    const c = ed.color;
    const rate = ed.rate < 0 ? hostRate(uni.bodies, ed.b) : ed.rate;
    // Dash speed grows with (log) throughput: an idle link crawls, a busy one streams. Dash length is
    // fixed in world units (~1.6), so short and long links share one rhythm.
    const spd = 0.4 + 0.5 * clamp(Math.log10(1 + rate / 1000), 0, 4);
    const dashes = Math.max(3, Math.round(uni.bodies[ed.a].pos.distanceTo(uni.bodies[ed.b].pos) / 1.6));
    for (let k = 0; k < uni.q.edgeSegs * 2; k++) {
      const t = Math.floor((k + 1) / 2) / uni.q.edgeSegs;
      const o = i * uni.q.edgeSegs * 2 + k;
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
  uni.lineGeo.setAttribute('color', new BufferAttribute(lc, 3));
  uni.lineGeo.setAttribute('aU', new BufferAttribute(lu, 1));
  uni.lineGeo.setAttribute('aSpd', new BufferAttribute(ls, 2));
  const lm = edgeMaterial();
  uni.edgeMat = lm;
  const lines = new LineSegments(uni.lineGeo, lm);
  lines.frustumCulled = false;
  uni.group.add(lines);
  uni.disposables.push(uni.lineGeo, lm);
}
