// Ripples: screen-facing rings (streams, GPU, agent sonar, impacts, supernova, deploy, probe pings, gateway)
// written into a fixed pool each frame; a ring below visibility or past the pool is simply dropped.
import { Color, type Vector3 } from 'three';
import type { BufferAttribute } from 'three';
import type { RipplePool, UniverseState } from './types.ts';
import { AGENT_C, DEPLOY_C, DL_C, GPU_C, MAX_RIPPLES, NOVA_HOT, TAU, WHITE } from '../palette.ts';
import { STATUS, clamp } from '../util.ts';
import { AGENT_PX, GPU_IDLE } from './tuning.ts';
import { dimOf } from './focus.ts';

const tmpCol = new Color();
const RIP_ATTRS = ['position', 'color', 'size', 'aW'];

/** Appends one ring to the pool (no-op when full or too faint to see). */
export function put(uni: RipplePool, x: Vector3, col: Color, size: number, w: number, inten: number): void {
  const r = uni.nRip;
  if (r >= MAX_RIPPLES || inten <= 0.002) return;
  const o = r * 3;
  uni.ripPos[o] = x.x;
  uni.ripPos[o + 1] = x.y;
  uni.ripPos[o + 2] = x.z;
  uni.ripCol[o] = col.r * inten;
  uni.ripCol[o + 1] = col.g * inten;
  uni.ripCol[o + 2] = col.b * inten;
  uni.ripSize[r] = size;
  uni.ripW[r] = w;
  uni.nRip = r + 1;
}

export function updateRipples(uni: UniverseState, t: number): void {
  const B = uni.bodies;
  uni.nRip = 0;
  // Streams: slowly expanding concentric rings, one per stream (max 4).
  for (const bi of uni.streamers) {
    const b = B[bi];
    const n = b.streams;
    const col = tmpCol.copy(b.color).lerp(WHITE, 0.35);
    for (let j = 0; j < n; j++) {
      const ph = (t * 0.16 + j / n + b.phase) % 1;
      put(
        uni,
        b.pos,
        col,
        b.size * 2 * (1.5 + 4.5 * ph),
        0.05,
        0.55 * Math.pow(1 - ph, 1.4) * Math.min(1, ph * 6) * dimOf(uni, bi),
      );
    }
  }
  // GPU: a thin cool ring breathing around the galaxy bulge, only while the GPU is actually working.
  for (const g of uni.galaxies) {
    const hb = B[g.body];
    const gpu = hb.e.metrics?.gpu;
    if (gpu == null || gpu < GPU_IDLE || hb.e.status === 'down') continue;
    const pulse = 0.5 + 0.5 * Math.sin(t * (0.6 + gpu * 2.2) + 1.7);
    put(
      uni,
      hb.pos,
      GPU_C,
      g.radius * (0.36 + 0.1 * pulse),
      0.035,
      0.35 * gpu * (0.6 + 0.4 * pulse) * dimOf(uni, g.body),
    );
  }
  // Agents: a slow sonar breath while idle (always alive), a burst of fast rings right after acting.
  for (const bi of uni.agents) {
    const b = B[bi];
    const d = dimOf(uni, bi);
    const bs = Math.max(b.size, AGENT_PX * uni.wpp);
    const breath = (t * 0.16 + b.phase) % 1;
    put(uni, b.pos, AGENT_C, bs * 2 * (2.4 + 3.2 * breath), 0.025, 0.32 * (1 - breath) * Math.min(1, breath * 5) * d);
    if (b.think > 0) {
      for (let j = 0; j < 3; j++) {
        const ph = clamp((1 - b.think) * 2.6 - j * 0.28, 0, 1);
        if (ph <= 0 || ph >= 1) continue;
        put(uni, b.pos, AGENT_C, bs * 2 * (1.4 + 6 * ph), 0.03, 1.5 * (1 - ph) * d);
      }
    }
  }
  // Impact: a body hit by an event (beam / comet arrival) rings once in the event's colour.
  for (let i = 1; i < B.length; i++) {
    const b = B[i];
    if (b.flash <= 0.02) continue;
    const ph = 1 - b.flash;
    const base = Math.max(b.size, 6 * uni.wpp);
    put(uni, b.pos, b.flashColor, base * 2 * (1.5 + 5 * ph), 0.06, 1.0 * b.flash * b.flash * dimOf(uni, i));
  }
  // Supernova: a white-hot flash disc, then three shock rings expanding far past the body (white first, then the
  // event's colour). Sized from the screen, so it reads the same on a 960 px pane and a 4K wall.
  for (let i = 1; i < B.length; i++) {
    const b = B[i];
    if (b.nova <= 0) continue;
    const ph = 1 - b.nova;
    const base = Math.max(b.size, 16 * uni.wpp);
    const d = dimOf(uni, i);
    put(uni, b.pos, NOVA_HOT, base * 2 * (2.5 + 5 * ph), 0.55, 3.2 * Math.pow(b.nova, 1.5) * d);
    for (let j = 0; j < 3; j++) {
      const p = clamp(ph * 1.5 - j * 0.2, 0, 1);
      if (p <= 0 || p >= 1) continue;
      put(
        uni,
        b.pos,
        j === 0 ? NOVA_HOT : b.novaColor,
        base * 2 * (1.5 + 24 * p),
        0.1 * (1 - 0.6 * p),
        3.6 * Math.pow(1 - p, 1.3) * d,
      );
    }
  }
  // Deploy: two quick gold rings on landing, then a faint halo that settles.
  for (let i = 1; i < B.length; i++) {
    const b = B[i];
    if (b.deploy <= 0) continue;
    const ph = 1 - b.deploy;
    const base = Math.max(b.size, 10 * uni.wpp);
    const d = dimOf(uni, i);
    for (let j = 0; j < 2; j++) {
      const p = clamp(ph * 1.3 - j * 0.25, 0, 1);
      if (p <= 0 || p >= 1) continue;
      put(uni, b.pos, DEPLOY_C, base * 2 * (1.2 + 11 * p), 0.07, 2.6 * Math.pow(1 - p, 1.3) * d);
    }
    put(uni, b.pos, DEPLOY_C, base * 3.2, 0.3, 0.9 * b.deploy * b.deploy * d);
  }
  // Probes: only a failing probe pings (fast, red); healthy ones stay quiet beacons.
  for (const bi of uni.probes) {
    const b = B[bi];
    const st = b.e.status;
    if (st !== 'crit' && st !== 'warn') continue;
    const crit = st === 'crit';
    const ph = ((((t * (crit ? 6 : 3) + b.phase - Math.PI / 2) / TAU) % 1) + 1) % 1;
    const base = Math.max(b.size, 5 * uni.wpp);
    put(
      uni,
      b.pos,
      crit ? STATUS.crit : STATUS.warn,
      base * (2 + 6 * ph),
      0.08,
      (crit ? 1.2 : 0.7) * Math.pow(1 - ph, 2) * dimOf(uni, bi),
    );
  }
  // Gateway: rings drifting outwards, like something arriving from far away.
  for (let j = 0; j < 3; j++) {
    const ph = (t * 0.09 + j / 3) % 1;
    put(
      uni,
      uni.gateway,
      DL_C,
      uni.gwSize * (0.5 + 2.4 * ph),
      0.03,
      0.15 * Math.pow(1 - ph, 1.5) * Math.min(1, ph * 5),
    );
  }
  const r = uni.nRip;
  for (let i = r; i < MAX_RIPPLES; i++) uni.ripSize[i] = 0;
  uni.ripGeo.setDrawRange(0, r);
  for (const n of RIP_ATTRS) (uni.ripGeo.getAttribute(n) as BufferAttribute).needsUpdate = true;
}
