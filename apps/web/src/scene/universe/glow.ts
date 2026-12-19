// The shared glow-sprite buffer (one Points object): every luminous thing writes its slots here, in a fixed order.
import { Color } from 'three';
import type { BufferAttribute } from 'three';
import type { UniverseState } from './types.ts';
import { COOL, GPU_C, HOT, MESH_PLANET, PROBE_C, WARM } from '../palette.ts';
import { clamp } from '../util.ts';
import { AGENT_PX, GPU_IDLE, IDLE_CPU } from './tuning.ts';
import { EMBER_C, EMBER_INTEN, EMBER_SIZE } from './afterglow.ts';
import { dimOf } from './focus.ts';

const tmpCol = new Color();
const GLOW_ATTRS = ['position', 'color', 'size'];

export function setGlow(
  uni: UniverseState,
  k: number,
  x: number,
  y: number,
  z: number,
  r: number,
  g: number,
  b: number,
  size: number,
  inten: number,
): void {
  const o = k * 3;
  uni.glowPos[o] = x;
  uni.glowPos[o + 1] = y;
  uni.glowPos[o + 2] = z;
  uni.glowCol[o] = r * inten;
  uni.glowCol[o + 1] = g * inten;
  uni.glowCol[o + 2] = b * inten;
  uni.glowSize[k] = size;
}

export function flushGlow(uni: UniverseState): void {
  for (const n of GLOW_ATTRS) (uni.glowGeo.getAttribute(n) as BufferAttribute).needsUpdate = true;
}

/** One sprite per body (slots 0..n-1); returns the next free slot. `sp` = spotlit body or -1. */
export function writeBodyGlow(uni: UniverseState, t: number, sp: number): number {
  const B = uni.bodies;
  const gp = uni.glowPos;
  const gc = uni.glowCol;
  const gs = uni.glowSize;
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
        // Busy lab: the core swells and brightens; idle (activity 0) is the original calm glow.
        size = 4.2 * (1 + 0.3 * uni.activity);
        inten = 0.28 * (1 + 0.9 * uni.activity);
        cc = WARM;
        break;
      case 'host': {
        const m = b.e.metrics;
        const cpu = m?.cpu ?? IDLE_CPU;
        size = uni.galaxies[b.galaxy].radius * (0.3 + 0.07 * Math.sin(t * (0.8 + cpu * 2.5)) * (0.3 + cpu));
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
        size = Math.max(b.size * 3, (bad ? 6 : 3.5) * uni.wpp) * (1 + (bad ? 1.8 : 0.6) * blink);
        inten *= bad ? 0.45 + 1.3 * blink : 0.32 + 0.45 * blink;
        if (!bad) cc = tmpCol.copy(b.color).lerp(PROBE_C, 0.7);
        break;
      }
      case 'agent':
        // Restrained glow; acting makes it swell and brighten, the rings and ripples do the rest.
        size = Math.max(b.size, AGENT_PX * uni.wpp) * (2.6 + 0.25 * Math.sin(t * 1.1 + b.phase) + 2.4 * b.think);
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
    inten *= dimOf(uni, i);
    size *= 1 + b.flash * 2.5;
    // Afterglow: recent agent work leaves a warm ember in the body's own halo (no extra sprite). At 0: +0, *1.
    const em = b.ember;
    size *= 1 + EMBER_SIZE * em;
    inten *= 1 + EMBER_INTEN * em;
    gc[k * 3] = (cc.r + b.flashColor.r * b.flash * 1.5 + EMBER_C.r * em) * inten;
    gc[k * 3 + 1] = (cc.g + b.flashColor.g * b.flash * 1.5 + EMBER_C.g * em) * inten;
    gc[k * 3 + 2] = (cc.b + b.flashColor.b * b.flash * 1.5 + EMBER_C.b * em) * inten;
    gs[k] = size;
  }
  return k;
}

/** Two extra sun halos (a soft warm skirt well inside the corona, a tight white heart), then the galaxy GPU glows. */
export function writeSunAndGpuGlow(uni: UniverseState, t: number, k: number): number {
  const B = uni.bodies;
  const gs = uni.glowSize;
  const coreCpu = B[0].e.metrics?.cpu ?? IDLE_CPU;
  const sunHalo = (1 + Math.sin(t * 0.9) * 0.05 * (1 + coreCpu)) * (1 + 0.25 * uni.activity);
  setGlow(uni, k++, 0, 0, 0, 1.0, 0.6, 0.3, 7.5 * sunHalo, 0.1 * dimOf(uni, 0));
  setGlow(uni, k++, 0, 0, 0, 1.0, 0.9, 0.76, 2.2, 0.36 * (1 + 0.8 * uni.activity) * dimOf(uni, 0));
  // GPU: a second, cooler inner glow in the galaxy core, pulsing at its own pace with utilisation.
  for (const g of uni.galaxies) {
    const hb = B[g.body];
    const gpu = hb.e.metrics?.gpu;
    // An idle GPU draws nothing: a tinted disc at 0 % reads as a big flat blob.
    if (gpu == null || gpu < GPU_IDLE || hb.e.status === 'down') {
      gs[k++] = 0;
      continue;
    }
    const pulse = 0.5 + 0.5 * Math.sin(t * (0.6 + gpu * 2.2) + 1.7);
    const inten = 0.28 * gpu * (0.55 + 0.45 * pulse) * dimOf(uni, g.body);
    setGlow(
      uni,
      k++,
      hb.pos.x,
      hb.pos.y,
      hb.pos.z,
      GPU_C.r,
      GPU_C.g,
      GPU_C.b,
      g.radius * (0.08 + 0.08 * gpu + 0.02 * pulse),
      inten,
    );
  }
  return k;
}

/** The internet gateway: a small bright eye with a wide faint halo. */
export function writeGateway(uni: UniverseState, t: number, k: number): number {
  const gw = uni.gateway;
  // The internet gateway: a small bright eye with a wide faint halo.
  const gsz = uni.gwSize;
  const breathe = 0.85 + 0.15 * Math.sin(t * 0.8);
  setGlow(uni, k++, gw.x, gw.y, gw.z, 0.75, 0.9, 1, gsz * 0.3, 0.6 * breathe);
  setGlow(uni, k++, gw.x, gw.y, gw.z, 0.45, 0.55, 1, gsz * 1.8, 0.1 * breathe);
  return k;
}
