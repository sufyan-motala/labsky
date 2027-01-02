// Data refresh (runs on every delta, not per frame): caches per-body metrics, status colours, emitter lists
// and galaxy tints from the store into the preallocated bodies.
import type { Color } from 'three';
import type { BufferAttribute } from 'three';
import type { UniverseState } from './types.ts';
import { AGENT_C, MESH_NONE, MESH_PLANET, WHITE } from '../palette.ts';
import { STATUS, bodyColor, clamp } from '../util.ts';
import { logSize } from '../math.ts';
import { DOWN_DIM } from './tuning.ts';
import { assignDownloads } from './downloads.ts';
import { refreshLinks } from './links-build.ts';

const downIds = new Set<string>();
const NO_METRICS: Record<string, number> = Object.freeze({}) as Record<string, number>;

export function refreshUniverse(uni: UniverseState): void {
  const s = uni.store;
  uni.crits.length = 0;
  uni.streamers.length = 0;
  uni.sparkers.length = 0;
  uni.probes.length = 0;
  uni.dlList.length = 0;
  // Sources currently failing, in a reused set (refresh runs on every delta: no per-call Set / filter / map).
  const down = downIds;
  down.clear();
  for (const x of s.sources) if (!x.ok) down.add(x.id);
  for (let bi = 0; bi < uni.bodies.length; bi++) {
    const b = uni.bodies[bi];
    const e = (b.id && s.entities.get(b.id)) || b.e;
    b.e = e;
    const m = e.metrics || NO_METRICS;
    const dim = down.has(e.source);
    b.glow = bodyColor(e, b.color, dim);
    const cpu = m.cpu ?? 0;
    // No logarithm of a negative reading: `busy` moves the orbit angle, which builds on its last value.
    const net = Math.max((m.rx || 0) + (m.tx || 0), 0);
    b.busy = clamp(Math.max(cpu, Math.log10(1 + net) / 8), 0, 1);
    // Planet size from memory, compressed: a 3 GB stack must not read as a second sun.
    if (b.kind === 'stack') b.targetSize = logSize(m.memBytes, 32 * 2 ** 20, 0.32, 0.075, 8) || 0.45;
    else if (b.kind === 'service') b.targetSize = logSize(m.memBytes, 16 * 2 ** 20, 0.12, 0.04, 6) || 0.17;
    if (b.kind === 'disk' && b.e.status === 'ok') b.color.set('#8d9cb8');
    if (b.kind === 'client' && !e.category) b.color.set('#a8c8ff');
    // Agents wear one identity colour (the HUD's agent accent) unless something is wrong with them.
    if (b.kind === 'agent')
      (e.status === 'ok' && !dim ? b.color.copy(AGENT_C) : b.color).lerp(WHITE, 0.12).multiplyScalar(0.42);
    if (e.status === 'crit' && b.kind !== 'client') uni.crits.push(bi);
    // Metric-driven visuals exist only when the metric does (no placeholders).
    const alive = e.status !== 'down' && !dim;
    const big = b.kind === 'host' || b.kind === 'core';
    b.streams = alive && !big && m.streams && m.streams > 0 ? Math.min(4, Math.ceil(m.streams)) : 0;
    b.dl = alive && !big && m.dl && m.dl > 0 ? m.dl : 0;
    b.qps = alive && !big && m.qps && m.qps > 0 ? m.qps : 0;
    b.blocked = clamp(m.blocked ?? 0, 0, 1);
    if (b.streams) uni.streamers.push(bi);
    if (b.qps) uni.sparkers.push(bi);
    if (b.kind === 'probe') uni.probes.push(bi);
    if (b.dl) uni.dlList.push(bi);
    if (b.mesh !== MESH_NONE) {
      // Bigger bodies carry more surface detail; small moons stay clean points of light.
      const a = (b.mesh === MESH_PLANET ? uni.planets : uni.moons).geometry.getAttribute('aInfo') as BufferAttribute;
      a.setY(b.inst, clamp((b.targetSize - 0.1) / 0.55, 0.12, 1));
    }
  }
  (uni.planets.geometry.getAttribute('aInfo') as BufferAttribute).needsUpdate = true;
  (uni.moons.geometry.getAttribute('aInfo') as BufferAttribute).needsUpdate = true;
  assignDownloads(uni);
  refreshLinks(uni);
  for (const g of uni.galaxies) {
    const hb = uni.bodies[g.body];
    const st = hb.e.status;
    g.mat.uniforms.uTintAmt.value = st === 'warn' ? 0.6 : st === 'crit' ? 0.85 : 0;
    (g.mat.uniforms.uTint.value as Color).copy(st === 'crit' ? STATUS.crit : STATUS.warn);
    g.mat.userData.bright = st === 'down' || down.has(hb.e.source) ? DOWN_DIM : 1;
    const temp = hb.e.metrics?.temp;
    g.mat.uniforms.uHeat.value = temp == null ? 0 : clamp((temp - 50) / 30, -1, 1) * 0.8;
    // Belt arcs take their disk's status colour. The per-point brightness is fixed (seg.f, drawn once at build), so a
    // segment is rewritten, and the buffer re-uploaded, only when its disk's colour actually changed.
    let beltDirty = false;
    for (const seg of g.belt) {
      const c = uni.bodies[seg.disk].color;
      if (c.r === seg.lr && c.g === seg.lg && c.b === seg.lb) continue;
      seg.lr = c.r;
      seg.lg = c.g;
      seg.lb = c.b;
      const arr = g.colors.array;
      for (let k = 0; k < seg.count; k++) {
        const o = (seg.start + k) * 3;
        const f = seg.f[k];
        arr[o] = c.r * f;
        arr[o + 1] = c.g * f;
        arr[o + 2] = c.b * f;
      }
      beltDirty = true;
    }
    if (beltDirty) g.colors.needsUpdate = true;
  }
}
